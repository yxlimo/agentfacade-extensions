# 设计决定与实测事实

AgentFacade 的配套插件：一份 core，加各 agent 的适配器（目前接了 pi、OpenCode、DeepSeek Harness），把网关配置的模型同步进各 agent 的 provider。本文记录**为什么这样做**，以及**在真实 agent 上量到的事实**；行为与用法见 [README](../README.md)。

## 各 agent 共同的约定

这几条不分 agent。改任何一条，所有适配器都要跟着改，否则「同一个插件」就名不副实。

- **不写 agent 的配置文件。** 注册只走 agent 自己的运行时 API。`models.json`、`opencode.jsonc`、`cordis.patch.yml` 都是用户的家产，写它们等于绕过 agent 的校验与备份。唯一的例外是我们自己那份 `~/.config/agentfacade/config.json`，见「网关地址从哪来」。
- **拉不到就不注册，而不是注册成空。** 不可达、超时、空清单、非 JSON——一律保持原状，用户原有的模型继续可用，只留一行警告。注册空表的后果见「状态机」。
- **provider 名独立。** 各 agent 都用 `agentfacade`，与用户已有的 provider（`buddy` 之类）各走各的，不覆盖，也不需要改名共存。

## 分层与归属线

```text
网关 /v1/models ──> core ──> ModelSpec[] ──> hosts/<agent> ──> agent 的运行时注册 API
```

- `core/` **不认识任何 agent**：没有 agent 的字段名、档位阶梯、环境变量名、命令文案。它做的是网关的约定——字段怎么取、缺省值是多少、`null` 与 `0` 怎么分、拉不到时怎么办。
- `hosts/<agent>/` **不认识网关报文**：它只接收 `ModelSpec[]`。报文长什么样是 core 的事。

两条线都由扫描强制，不靠自觉：

- `core/test/check.ts` 扫 `core/` 的源文件，出现 agent 词汇即失败。
- `scripts/check-boundary.ts` 扫各适配器的**生产源码**，出现网关协议词汇（`display_name`、`context_window`、`capabilities.*`、`limit.*`、`dialect=` …）或写文件 API 即失败。只扫代码不扫注释——注释里解释网关字段名是适配器作者需要的。

为什么值得用扫描守：网关报文形状一度在各适配器的测试里各存一份，网关换渲染时每个适配器都得改；现在报文形状只有一份，在 `core/test/fixtures/gateway-openai.json`。

## ModelSpec 契约

单一跨 agent 契约，`core/types.ts`：

```ts
interface ModelSpec {
  id: string;
  displayName: string;
  reasoning: boolean;
  efforts: string[];
  contextWindow: number;
  maxOutputTokens: number;
  toolCall: boolean | null;
  modalities: { input: string[]; output: string[] } | null;
  cost: {
    inputPerMillion?: number;
    outputPerMillion?: number;
    cacheReadPerMillion?: number;
  } | null;
}
```

三条语义必须分开，混了就会替网关下结论：

| 值 | 含义 | 例子 |
| --- | --- | --- |
| `null` | 网关没说 | `toolCall: null` 不是「不能调工具」 |
| `false` | 网关明确说不支持 | `capabilities.tools.supported: false` |
| `0` | 明确的零 | `price: 0` 是免费，不是「没报价」 |

具体后果：

- `reasoning` 缺省为 `true`（不知道不等于不支持）；`toolCall` 缺省为 `null`（不替 agent 猜）。
- `efforts` 原样保留：不排序、不改名、不去重、不补 `off`。网关真会发 `midium` 这种拼写。
- `modalities` 只有两侧都是字符串数组才取；一侧缺失是 `null`，不是 `[]`——`input: []` 是「一个模态都不收」，替网关填等于我们宣布一个不存在的限制。
- `cost` 三个键各自独立：只报输出价时输入那侧不出现。补 0 会把「没说」变成「免费」。
- 缺省值 `contextWindow: 200000`、`maxOutputTokens: 4096` 在 core，因为那是**网关**的约定，各 agent 应给出同样的窗口。

## 报文方言与出站协议：目录锁 openai，模型请求默认 responses

网关同一份目录有不止一种渲染，由 `?dialect=` 或请求头决定，**默认值在网关那边**。core 在 URL 上显式写 `?dialect=openai`，不依赖网关默认值：默认值一改，解析的字段名整体错位，而且不报错、只静默拿到一堆缺省值。模型目录仍走这条：`<gw>/v1/models?dialect=openai`（拼法在 `core/gateway.ts` 的 `modelsUrl`，与出站协议无关）。

三宿主的模型请求默认走 responses（`openai-responses`），base 入口为 `/openai/v1` 族。协议标识、默认协议与每种协议的 base 后缀在 `core/protocol.ts` 一处定义，宿主只消费标识与名、不各自猜：

| 协议标识 | 网关端点前缀（`apiBaseUrl`） | SDK baseURL（`apiSdkBaseUrl`） | 说明 |
| --- | --- | --- | --- |
| `openai-responses`（默认） | `/openai/v1` | `/openai/v1` | OpenAI SDK 自己拼 `/responses` |
| `openai-completions` | `/openai/v1` | `/openai/v1` | OpenAI SDK 自己拼 `/chat/completions` |
| `anthropic-messages` | `/anthropic/v1` | `/anthropic` | Anthropic 官方 SDK 自己拼 `/v1/messages`，baseURL 不能再带 `/v1`（否则打到 `/anthropic/v1/v1/messages`）；opencode 的 anthropic provider 只拼 `/messages`，所以那一侧用端点前缀 `/anthropic/v1` |

手动覆盖入口：`config.json` 顶层 `"api"`（`core/gateway-config.ts` 的 `resolveConfiguredApi` 读取、写错的值报错不静默降级；opencode 把它反查成协议包 `packageForApi`），以及各宿主自己的配置面（pi 的 `PluginOptions.api`、opencode 的 `options.pkg`、dsh 的 `config.api`）；优先级是宿主面 > config.json > 默认。base 拼接在 `core/protocol.ts` 的 `apiBaseUrl` / `apiSdkBaseUrl`：末尾斜杠归一；网关自带 query 时用 `&` 接在已有参数后面（拼出第二个 `?` 会让后面的参数被忽略、请求照样 200——拼错比报错更难查）。google 等没有进 core 后缀表 的协议本插件不承接，按模型拼路径的需求另立单再议。

请求地址自带 query 时必须用 `&` 接在已有参数后面。拼出第二个 `?` 会让它之后的参数被网关忽略——方言静默失效，而请求照样返回 200。这一条对目录与 base 拼接同样成立，收在 `gatewayUrl` / `apiBaseUrl` 两处。
字段对照：

| openai 渲染 | 含义 |
| --- | --- |
| `name` | 展示名（缺失回落 `id`） |
| `limit.context` / `limit.output` | 窗口 / 输出上限 |
| `capabilities.reasoning.supported` / `.effort` | 是否支持思考 / 档位 |
| `capabilities.tools.supported` | 是否可调工具 |
| `modalities` | `{ input: [...], output: [...] }` |
| `cost.text.input.price` / `.cache.read` / `.text.output.price` | 每百万 token 的美元价 |

## 网关地址从哪来

每个 agent 的解析顺序，前面优先：

```text
<agent 自己的环境变量> → FACADE_GATEWAY → ~/.config/agentfacade/config.json
  → ~/.config/buddy-helper/config.json（旧名，保留兼容）→ 默认 http://127.0.0.1:6450
```

- 环境变量名留在各适配器里——那种名字本身就是 agent 的事实。`config.json` 由 core 读写、各 agent 共用一份：「连到哪台网关」是全机一个事实，没理由让每个 agent 各配一遍。
- 前几级写成非 http(s) 时**直接报错，不悄悄换成下一级**：用默认地址顶上去会让人以为配置生效了，然后在「明明配了却不生效」里绕很久。
- 这份文件是我们自己的，可以写；agent 的配置文件永远不写。
- `/agentfacade connect` 的归一化规则：没有 scheme 补 `http://`；scheme 是 `http` 且没写端口时补 `:6450`（`https` 不补，443 是它自己的默认）；末尾斜杠去掉；非 http(s) 一律拒绝且不写文件。写完立刻刷新一次——拉不到只报告原因、不回滚文件，换网络是正常操作。

## 密钥从哪来

与地址同一套分层：环境变量名是 agent 的事实，文件是全机一份。

```text
<PREFIX>_FACADE_API_KEY → FACADE_API_KEY → ~/.config/agentfacade/auth.json → 没有
```

- 形状与 pi 自己的 `auth.json` 一致（`{ "<provider>": { "type": "api_key", "key": "…" } }`，0600，原子写）：pi 用户已经熟悉这个文件，密钥落盘就不该再造一个私有格式。
- 坏 auth.json **只 warn、不中断**，降级成空密钥：这与地址那条「坏地址报错」相反，因为地址错了会连到错的地方，密钥错了只是不带鉴权，没必要挡住模型同步。
- 三个 agent 共用 `resolveHostAuthKey({ prefix })`：拼环境变量名的规则只写一处，否则三份实现里迟早有一份拼错。
- 密钥用于两处：拉目录的请求头、agent 自己的模型请求。DeepSeek Harness 的配置只承载 `apiKeyEnv`（名字），密钥本身不进配置文件。

## 定时轮询

`core/poll.ts` 的 `startCatalogPolling({ prefix, refresh, apply })` 是唯一入口：

- `refresh` 只负责「拉一次并交出 id」，`apply` 只负责「让新清单生效」；**变化判定与「变了才 apply」在 core**。
- 为什么不让每个 agent 自己拼：第一版三个端各自组装轮询，写法一歪就变成「每轮重写一次配置」，dsh 那次尤其危险——写 settings 是有副作用的持久化动作。现在 host 只交两个函数，想歪也歪不到哪去。
- 用 `setTimeout` 链而不是 `setInterval`：上一次没回来就不排下一轮，慢网关不会把请求堆起来。定时器一律 `unref()`，轮询不该拦住进程退出。
- 间隔：`<PREFIX>_FACADE_REFRESH_MS` → `FACADE_REFRESH_MS` → `config.json` 的 `refreshMs` → 300000，钳到 ≥ 30000。这条链**故意宽容**：间隔是节奏旋钮，写坏只会得到不合适的节奏，钳回下限没有静默危害；按地址的规矩来会让一次手滑挡住整个模型同步。
- 变化只在 id 集合有增删时算（重排不算）：用户看到的清单没变，就不该有日志、也不该重新注册。

## 状态机：拉不到怎么办

所有 agent 必须给出同一个答案，所以这段在 `core/sync.ts`：

- 拉不到、空清单、非 JSON、`data` 不是数组 —— 都**不替换**已注册的清单。
- 空清单算**失败**而不是成功：拿 0 条去注册等于把用户手上的模型清空（整表替换语义）。
- 调用方取消（agent 重刷时 abort 上一次）**不算错误**，不写 `lastError`：把它记成错误会让每次正常启动都多一条吓人的警告。
- 地址写错时不覆盖上一次的网关地址，否则排障时连「原来指哪」都看不出来。

## 探活（只接了 pi，只探网关存活）

探活只回答一个问题：网关本身活没活。`core/probe.ts` 发一次 `GET <gw>/health`（带 apiKey 时带 Authorization），不逐模型发请求——这个插件只负责同步模型，某个模型此刻的状态不归它管，探活回答不了也不假装回答。`probeModels` 签名保留（`models` 参数还在），语义改为「要展示的模型名清单」：判定只问一次，逐条摊开同状态、延迟为整次请求耗时。host 只负责取模型名清单、调一次、把表打印出来。OpenCode 与 dsh 本轮不接线，但可以直接复用同一份 core，不需要各抄一份。

状态与处置都在 core 判定，host 只打印状态名：

| 状态 | 触发 | 用户的下一步 |
| --- | --- | --- |
| `ok` | 200 且 body 是对象、`status === "ok"` | 网关活着 |
| `unreachable` | 连接类错误（fetch 抛错、无响应） | 查网关地址 |
| `auth` | 401 / 403 | 查密钥 / 权限 |
| `timeout` | 本地计时器到点 / fetch 抛 AbortError | 重试或调高预算 |
| `cancelled` | 调用方的 signal 先到（不是超时，也不是网关的错） | 重新发起 |
| `unclassified` | 其余：非 200、非 JSON、`status` 不是 `"ok"`——`detail` 带 HTTP 码与截断后的可读摘要 | 读 `detail` 原文 |

判定只认 `status` 字段，不解析 `providers` 之类的细节：新口只有 `{status:"ok"}`，旧口的完整 `providers`/`upstreams` 多带字段也无所谓。旧的逐模型分类词（quota / missing / throttled / upstream）连同 402/404/429/502 的分流一起删掉，不再产出——它们回答的是「哪个模型出了什么错」，那是探活不该管的事。

`detail` 取错误体摘要并截断；错误体先截到 4096 字符再压平/解析——几 MB 的正文不该被复制三份。非 JSON、空体、超长体都不能抛；回显的密钥抹成 `***`。`concurrency`/`timeoutMs` 非正、NaN 一律钳回默认值（签名为兼容保留 probePlan 的计数口径；实际只发一次请求，`worstMs` 就是一次超时预算，与展示几个模型名无关）。宿主把最坏耗时印出来、在 await 之前发出；能拿到 ctx 的取消信号就透传，拿不到就如实不声称支持。

为什么输出末尾固定一句「探活只探网关本身是否存活，不代表某个模型此刻能不能用」：网关活着不保证派单能成（真实派单还带着会话头、思考档位、长上下文），网关没答上也不等于模型不可用。这条判断只写在探活的输出里，不做成派单闸门。

## pi

- 用扩展注册路径（`registerProvider`），不是写 `models.json`。
- **`cost` 与 `compat` 必须写在每条模型上**。pi 对两条注册路径的归一化程度不同（1.5.2，`provider-composer.js`）：`models.json` 一路由 `modelFromJson()` 补 `cost` 默认值、`applyModelsJson()` 用 `mergeCompat` 把 provider 级 `compat` 并进每条模型；扩展注册一路的 `extensionModelFromDefinition()` 只是展开定义，provider 级的一个都不下发。缺了会怎样（实测）：
  - 缺 `cost`：请求在第一个 SSE 事件上抛 `Cannot read properties of undefined (reading 'tiers')`。
- **compat 按协议分开写（默认 responses）**。responses 的 compat 形状（pi-ai 1.5.2 `dist/providers/compat-schema.d.ts` 的 `OpenAIResponsesCompatSchema`）没有 `sendSessionAffinityHeaders` 也没有 `forceAdaptiveThinking`；会话亲和在 responses 走 `session-id` 头（`sessionAffinityFormat: "openai"` 必须显式，缺省由 provider/openrouter.ai 检测）+ 请求体 `prompt_cache_key`。`forceAdaptiveThinking` 与 `sendSessionAffinityHeaders` 只在 anthropic-messages 协议下保留（旧口径：缺 `forceAdaptiveThinking` 时 pi 发 `thinking.budget_tokens` 而非 `output_config.effort`，整条绕过）；openai-completions 下保留 `sendSessionAffinityHeaders: true`（pi-ai completions 内部据此发 `x-session-affinity` 头）。旧 TS 网关实测三口带会话头均 200，只证明旧口径，不对新 Go 网关头行为下断言。
- 已知行为：网关档位里出现 `default`（pi 没有这一档）时它排在已知档位之后，于是 pi 的 `max` 会映到 `default`。这是上游报出来的形状，不是插件的选择。
- 写缓存价恒为 0：网关只报输入 / 输出 / 读缓存三侧。网关没报价时四格全 0——0 在 pi 里表示不计价，pi 没有「未知价格」这个状态。

## OpenCode

- 必须用 **v2 插件 API**：default 导出 `{ id, setup(ctx) }`，provider 通过 `ctx.provider.transform((editor) => editor.add({ info, models }))` 注册。v1 的函数返回 hooks 形状在 2.2.7 上直接加载失败：`Plugin must export a default definition with an id and an effect or setup function`。
- 实测的运行时形状（2.2.7，用最小插件把对象 dump 出来比对）：

  ```text
  模型：{ id, modelID, providerID, name,
          capabilities: { tools, input: [...], output: [...] },
          variants: [{ id, settings: { … } }], time: { released }, cost: [], status: "active",
          enabled: true, limit: { context, output } }
  provider：{ id, name, activation, package, settings: { baseURL, apiKey } }
  ```

- **档位在 OpenCode 上靠 `variants` 表达**。v2 没有 `capabilities.reasoning`；条目形状取自 opencode 源码 `packages/core/src/variant.ts`：按 provider 的 `package` 分叉——默认包是 `@opencode/ai/providers/openai-compatible-responses`（`openResponses` 协议，variant.ts:117-120），每档一条 `{ id, settings: { reasoningEffort: effort, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } }`（`responsesEffort`，variant.ts:113-115），`off`/`none` 档 id=`"none"` 且不带 `reasoningEffort`（toggle 的 off 条在 efforts() 外承载，variant.ts:54）；开关（efforts 为空）时给 `none` + `thinking` 两条，thinking 档同 `responsesEffort("high")` 形状。数据源是 core 的 `ModelSpec.reasoning` 与 `ModelSpec.efforts`（与 pi 的 `thinkingLevelMap` 同源）；`reasoning === false` 恒为空数组，绝不替网关改档位名、也不去重。选这个包而不是 `@opencode/ai/providers/openai` 的依据：后者走 `openaiResponses`（variant.ts:108-111），effort 默认值带 `none`/`minimal`/`xhigh` 并按 `id.startsWith("openai/")` 分叉，且其 routes 是 `[responses, chat]` 双路，与「纯 responses 语义、与 chat 兼容包区分明确」的取向不合；前者是纯 OpenResponses，`Endpoint.path` 拼 `baseURL + "/responses"`。
- `package` 必须是导出 `model(modelID, settings)` 的模块：`@ai-sdk/anthropic`（v1 写法）能加载但请求失败；`@opencode/ai/providers/openai-compatible-responses` 取自 opencode 源码的 provider 表（见上条依据），换包就是换方言，换之前先验一次真实请求。
- 配置键是复数 `plugins`，条目必须是目录。
- `toolCall === null` 时按支持处理（与 pi 缺省一致）；`modalities === null` 时退回录制常量。

## DeepSeek Harness

- 生效落点是 `ctx.settings`（dsh 自己的持久化 API，落到 profile patch，等价于在设置页保存一次）。不碰 `cordis.patch.yml` / `settings.yaml`——那是用户的配置，绕过 dsh 的校验与备份。
- 写 API 按**能力探测**分叉，不看版本号（上游以 rc.N 高频迭代，接口形状反而稳定）：

  | 能力 | 有 | 没有时的降级与代价 |
  | --- | --- | --- |
  | `mutate` | 只写命名路径 | 退到 `replace`/`update`：整段提交，从脱敏快照重建会静默删掉凭据字段 |
  | `expectedRevision` | 冲突可检测 | 读一次写一次，冲突不可检测 |
  | `isVolatilePath` | agent 拦坏配置 | 插件自己按 `llm-pi-ai` 的 Config 形状校验（providers 在各版本都是 volatile） |

  走了哪条分叉要留下痕迹（状态与日志里记 `mutate+revision` / `replace` 之类）。
- `llm-pi-ai` 的模型级 `reasoningEfforts` **不是字符串数组**，是 `false | dict`：键必须落在封闭词汇 `off|minimal|low|medium|high|xhigh|max`，值是协议里的拼写，`off` 可以是 `null`（什么也不发）。塞成数组会被 schemastery 拒：`reasoningEfforts expected false | {…} but got [...]`，于是写入必然失败、agent 完全不可用。交集为空时整个字段省略（不是 `[]`，也不是 `{}`）。
- 默认协议是 `openai-responses`，与 pi 一致（旧口径曾选 openai-completions 避 anthropic 的空签名 thinking 块；现默认 responses 同理避开该风险）。手动覆盖走插件配置 `config.api`，优先级高于 `config.json` 的 `"api"`。google-generative-ai 不在本轮支持范围，`validate` 继续拒绝。
- `baseURL` 口径跟着协议变（`apiSdkBaseUrl`，pi-ai 走 Anthropic 官方 SDK 拼 `/v1/messages`）：`openai-responses` 与 `openai-completions` 都带 `/openai/v1`，`anthropic-messages` 到 `/anthropic`（不能再带 `/v1`）。
- `apiKeyEnv` 只写环境变量**名**，密钥本身绝不进配置。
- 启动时等 `llm-pi-ai` 的 settings 条目变为 ACTIVE 再同步：dsh 并发激活插件且 `settings.describe()` 只列 ACTIVE 条目，本插件只 `inject ["settings"]`，会在 `llm-pi-ai`（`inject ["llm"]`）还处于加载态时先跑。直接 `describe()` 会把「暂时看不到 providers」判成永久失败，真实 headless 启动里路由永不注册。改为订阅 `settings/document-updated` 直到条目出现（上限 `config.settingsReadyTimeoutMs`，默认 5 秒），超时仍报原来那句找不到条目的错。
- dsh 的 ctx 是反射代理，读没有 inject 的属性会抛 `cannot get property "..." without inject`；context 也没有 `signal` 服务，所以同步不传取消信号（访问 `ctx.signal` 会让真实插件在注册前崩掉）。
- 启动写入不能在 `apply` 里直接 `await settings.mutate`：dsh 的 `configEditor.edit`（0.3.0-rc.3 源码同）会先 `reconcileProfilePatches` → `ctx.loader.await()`，而 loader 的待办里包含本插件仍在 LOADING 的 fiber，变成自己等自己死锁。启动路径改为分两段：先把 `providers.<route>` 合并进 `llm-pi-ai` 的内存 config 并调用条目的 `entry.update`（差异全在 volatile 的 `providers` 下，`loader/volatile-update` 同步触发 `llm-pi-ai` 重注册路由，不触发 `loader.await`），让首个请求前路由就位；`apply` 返回后再由 `state.ready` 做 `settings.mutate` 持久化（写入前重读 `describe` 拿最新 revision，成功/失败都回写 `state.report` 与 `state.lastError`，不产生未处理异常）。


## 会话身份头

网关要能区分「哪个会话／哪个子代理」发的请求。这一层只在**出站请求**上加头，不参与 provider 注册，因此与网关是否可达无关：钩子在扩展加载时注册，网关挂了也照样挂上。

共享的是**归一化**，不共享注册方式（每个宿主的注入点各不相同，且头名里有宿主词汇）：

| 位置 | 内容 |
| --- | --- |
| `core/session-headers.ts` | `normalizeSessionId` / `normalizeAgentName` / `buildSessionHeaders`。头名由调用方传入，core 不出现任何宿主词汇 |
| `hosts/*/session-headers.ts` | 各自认识自己的钩子形状与头名 |

三条不变量（都是「写错就静默不生效或弄坏路由」的地方，各有能变红的用例）：

1. **三格各自独立**：`agentfacade-session-id` / `agentfacade-parent-session-id` / `agentfacade-session-name` 各写各的 —— 解析到就发，解析不到就省略那一格。根会话没有父 id 那一格，但自己的 id 与名字照发；「没有父 id」不再是整批不发的理由。
2. **解析不到就省略，绝不写空值**：空串头表示不了「没解析到」，只会把网关带偏。
3. **不碰路由头**：pi 的 `x-session-id` / `x-session-affinity` 会被 pi-subagents 改写成父会话 id 用来命中父会话的 prompt cache，覆盖它就是让父会话缓存失效。

各宿主的事实：

| 宿主 | 注入点 | 写的头 | 拿不到的 |
| --- | --- | --- | --- |
| pi | `before_provider_headers`（可原地改 `event.headers`）；`before_agent_start` 先记权威 agent 名（`<active_agent name="…">`） | 三格都写：`agentfacade-session-id`、`agentfacade-parent-session-id`、`agentfacade-session-name` | — （父 id 取自 `sessionManager.getHeader().parentSession` 指向的文件首行，有界读 64KB） |
| opencode | `ctx.session.hook("model.request")` 改 `event.headers` | 三格都写；父 id 镜像原生 `x-opencode-parent-session-id`，名字取 `event.agent` | — （父 id 与名字都来自 opencode 本身；原生 `x-opencode-*` 一个字节都不动） |
| dsh | cordis 事件 `llm-pi-ai/request-headers`（waterfall） | 只写 `agentfacade-session-id` | 父会话 id 与名字：该钩子的上下文只有 `provider/model/sessionId/purpose/baseURL` |

dsh 的两处宿主约束值得记下：它的 provider profile 只有**静态** `headers`（`z.dict(z.string())`），放不下每会话不同的 id，所以必须走请求级钩子；那条 waterfall 的监听器必须**恰好**调一次 `next()`（它代表剩下的监听器，重调会让下游执行两遍），且抛错会让整次调用以 `REQUEST_HEADERS` 失败，所以写头失败只丢这一格头。

### 只在自己的 provider 上发

会话 id 与 agent 名不该发给第三方。用户选任何别家模型（Anthropic 直连、别家网关、本机推理）时，这三个头一个都不能出现 —— 否则等于把本机的会话身份随请求送给外部端点。

判定收在 core 的同一个出口，签名强制要 provider：`buildSessionHeaders(identity, { id, name })`。`id` 不是字符串、或 `id !== name`、或 `name` 为空 → 返回 `{}`。这是 fail closed：拿不到 provider 就宁可不发头，绝不退回「全量发」。不导出成「格式化 + 独立 gate 两个函数」—— 那会让「忘了调 gate」重新成为可能，而本次的缺陷正是这个形状（三个宿主各自都能选择不判断）。

这条 gate 的强度完全取决于宿主交进来的 `id` 是**这次请求的真实去向**：宿主若把 `id` 写成自己的名字（或写死常量），`id === name` 恒成立，gate 对任何 provider 都打开。这不是假想——把 dsh 的 `id` 改成 `"agentfacade"` 之后，「别家 provider 一个头都不发」的用例立刻变红，泄漏的正是这三格身份头。所以三宿主的 `id` 一律从请求现场取，不缓存、不兜底成常量。

| 宿主 | provider 取值 | 为什么是这个 |
| --- | --- | --- |
| pi | `ctx.model?.provider` | 事件体 `BeforeProviderHeadersEvent` 只有 `type` 与 `headers`；handler 拿到的是裸 `ExtensionContext`，`getModel()` 只挂在 `ExtensionToolContext` 上，所以只能读 `ctx.model` 属性 |
| opencode | `event.model.providerID` | 事件对象没有顶层 provider 字段，provider 在 `model.Ref` 里（`{ id, providerID, variant? }`） |
| dsh | `request.provider` | 就是路由键字符串；读 `config.providerName ?? PROVIDER_NAME` 解析后的值，不写死 `"agentfacade"` |

两处刻意的取舍：

- `ctx.model` 是「当前模型」而非「本次请求的模型」。中途换模型由 `setModel` 完成，之后的下一次请求读到的已是新模型，所以按它判定是对的；但 `ctx.model` 为 `undefined` 时（例如启动早期）按 fail closed 不发头。
- opencode 原生支持按 provider 收窄注册（`session.hook(..., { providerID })`），本插件**不用**它：判定藏进运行时会让三宿主行为不一致，测试也只能验到「我们传了参数」，验不到「别家 provider 不写头」。

## MCP 同步与 Web 工具替代

模型目录之外，网关还有两组能力同样只在 core 认报文形状，宿主只做运行时注册：

- **MCP 清单**（`core/mcp.ts`）：`GET <gw>/v1/mcp/servers` 公开可读，条目只有 `id`/`name`/`endpoint`/`transport` 四格，`endpoint` 是相对网关的 `/mcp/<id>`，拼绝对地址在 core。空数组是合法成功，表示「没有服务器了，应当卸载本插件管过的全部条目」——这与模型目录「空清单算失败」相反，因为模型目录是整表替换语义、拿 0 条注册等于清空用户模型；MCP 这边没有条目本来就是一个可表达的状态，拉取失败才保留现状。同步状态机与模型目录同构（`createMcpSync`）：按 id 排序比较规范化签名，顺序重排不算变化，只有签名变了或首次成功才 `apply`，`apply` 成功才更新已应用基准、失败下轮重试。轮询（`startMcpPolling`）与模型目录同间隔（同一条 `refreshMs` 解析链）、同 setTimeout 链纪律，但变化判定独立：MCP 清单不变不触发注册动作，连续相同的拉取失败不重复刷屏。单台注册失败（宿主抛错、与用户条目冲突等）按条捕获并 warn，跳过该台不影响其余；当前实现里这类逐条失败不会让整批 `apply` 失败，因此已应用签名仍记下整份清单，只有清单下次变化才会再尝试该台。这是宿主 API 无法区分「永久同名冲突」与「暂态拒绝」时的有意收敛，避免每轮对用户同名条目重复告警。
- **Web 搜索/抓取**（`core/web.ts`）：`POST <gw>/v1/web/search` 与 `<gw>/v1/web/fetch` 受网关前门密钥保护，沿用 core 的 apiKey 解析；请求只序列化调用方提供的字段，响应严格校验后归一（逐项错误留在结果里，不把单项失败升级成整次失败）。默认超时 125 秒是网关侧搜索的实测量级，与目录拉取的库预算（5 秒/宿主自定的 1.5–2 秒）不是一回事，所以单独定在 core。格式化文本（`formatWebSearch`/`formatWebFetch`）的形状也收在 core，保证三宿主给模型的文本一致。

宿主名清洗在 core 一次做完（`assignMcpServerNames`）：从服务器 `name` 出发，非法字符替换 `_`、空则 `mcp`、截到 32 字；冲突判定按大小写不敏感且 `-`/`_` 等价、加 `_2`/`_3` 后缀并在 32 字内截断。`-`/`_` 等价与大小写不敏感是 pi 的规则，从严用于所有宿主：同一个名字在别的宿主区别更宽时，从严只多加一个后缀，宽了会让后注册的静默覆盖先注册的。纯函数、按 id 排序后占位，重排输入不改变结果，不依赖注册顺序。

开关在 `core/features.ts` 一处解析：宿主选项 > `~/.config/agentfacade/config.json` 顶层同名布尔字段 > 宿主默认；旧名 config 不承载这两个字段。写错值返回错误，宿主只 warn 并禁用对应功能，模型同步不受牵连。默认值的宿主差异是刻意的：pi 的 `registerTool`/`registerMcpServer` 是给扩展公开的注册面，装上插件的人预期它生效，默认开；opencode 覆盖内置工具、dsh 替换 web provider 选择，都是改动用户当前 agent 行为的动作，默认关、手动打开。`writeFacadeConfig` 写网关地址时保留同文件其它顶层字段（`api`/`refreshMs`/`mcp`/`web`），否则 connect 一次就把开关抹回默认。

各宿主的接线与上游依据：

- **pi**：`registerMcpServer(name, {url, headers?, description})` / `unregisterMcpServer(name)` 是 pi 1.10.0 已安装包 `dist/core/extensions/types.d.ts` 里的扩展 API（`packages/coding-agent/src/core/extensions/types.ts` 同源），注册只作用于当前会话、不落盘，同名再次注册即替换；`registerTool` 的工具定义形状同源（`ToolDefinition`）。两个 API 都可选：缺失时 warn 跳过；`registerTool` 抛错逐个捕获并 warn，不冒泡影响模型注册。工具执行每次重新解析网关与密钥，`connect`/`key`/`refresh` 命令触发模型刷新时也顺带刷 MCP（失败只 warn）。
- **OpenCode**：v2 上下文的 `ctx.mcp.transform` 编辑器（`list/get/set/update/remove`，形状照本插件给 `OpencodeV2Context` 声明的最小面）与 `ctx.tool.transform`。MCP 条目写 `{type:"remote", url, headers?}`；本插件维护自己管过的名字集合，用户原有的同名条目不覆盖、不删除（warn 跳过），重复 apply 只做差异。Web 工具覆盖同名内置工具：上游 registry 同名 `add` 直接按键替换，不需要先 `remove`（先删后加在 `add` 抛错时会丢掉内置工具）；覆盖时保留内置工具的 `options`（codemode 暴露策略），没有则退回 `{codemode:false}`。`webfetch` 保留内置参数形状（含 `format`/`timeout`），参数 schema 限制 timeout ∈ (0,120]，执行时先校验 http(s) URL 与 timeout 范围、去 fragment、`format="html"` 走 raw 模式、`timeout` 秒转毫秒（上限 120 秒），权限先过 `ctx.permission.assert` 且搜索带 `save:["*"]`、抓取按站点规则 `save:[origin, origin/*]`（通配 URL 无站点时按上游给字面量或空数组）。MCP/Web 初始化排在模型刷新失败早退之前。
- **DeepSeek Harness**：只确认 `inject` 仍是 `["settings"]`，MCP 与 Web 都经 `ctx.get("mcpManager")` / `ctx.get("web")` 取可选服务，缺失只 warn、不让插件不激活——`mcpManager.register(name, entry)` 返回 disposer、与用户已配置的同名服务器冲突时抛错（上游 `packages/mcp/mcp-manager/src/index.ts`），逐条捕获后保留用户条目；`ctx.web.registerSearchProvider/registerFetchProvider` 与 `listProviders()`（上游 `packages/web/web/src/index.ts`）同理，已有 id `"agentfacade"` 时不重复注册。注册后用 loader volatile 更新把 web 条目（`options.id==="web"` 或 `name==="@deepseek-ai/dsh-web"`）的 `searchProvider`/`fetchProvider` 钉为 `"agentfacade"`，与 provider 路由的 volatile 写入同法，不触发持久化。

边界：以上网关路径只出现在 `core/mcp.ts` 与 `core/web.ts`；`scripts/check-boundary.ts` 把三条新路径列为宿主禁词，宿主源码不得出现。

## 测试契约

- `core`：纯函数 + 一次 fetch，用例注入 fetch，不起网络。
- 每个 `hosts/*`：假 agent API，断言注入的配置对象逐字（手写快照），并断言失败路径不注册。
- 网关报文形状只有一份，在 `core/test/fixtures/gateway-openai.json`；适配器测试直接构造 `ModelSpec[]`。
- `scripts/check-boundary.ts` 管层与层之间的边界，属于全仓，不属于任何单个适配器。
- 每条分叉（能力探测、方言、cost 语义）都要有能变红的用例：改一处实现，跑测试必须红。

## 已知缺口

新 Go 网关路由未 ready，本轮只对旧 TS 网关（6450）与本地结构验证，不对新网关的头行为下断言。旧网关实测 responses/chat/messages 三口带会话头均 200，只证明旧口径。各宿主对新口的真实请求（responses 的 `session-id` + `prompt_cache_key`、opencode 纯 responses 包、dsh 的 responses baseURL）都还没在新口上验过，待网关 ready 后逐宿主实测。google-generative-ai 协议不在本轮支持范围。
## 非目标

- 不做局域网扫描找网关：只试解析出的那一个地址。猜错等于对着错的网关取清单。
- 不在 `core` 里做任何 agent 特化。需要新的事实，先进 `ModelSpec`，再由各适配器决定怎么表达。
