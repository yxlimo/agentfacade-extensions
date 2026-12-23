# AgentFacade Extensions

自动同步 AgentFacade 网关配置的模型。

支持 pi、OpenCode、DeepSeek Harness。

## 它是什么

把 AgentFacade 网关里配好的模型，同步进你正在用的 agent。网关里加了模型、换了主路由，重启一下就能看见——不用手改 `models.json`，也不用再维护第二份清单。

## 快速开始

### pi

```bash
pi install npm:pi-agentfacade
```

重启 pi，`/agentfacade` 显示注册了几条模型、来自哪个网关、最后一次刷新时间。

### OpenCode

`opencode.jsonc` 里加一条（需要 OpenCode 2.x）：

```jsonc
{
  "plugins": ["opencode-agentfacade@latest"]
}
```

### DeepSeek Harness

```bash
dsh plugin --profile <profile> add dsh-agentfacade
```

### 连到网关

默认 `http://127.0.0.1:6450`。指到别处，用命令写进配置文件：

```text
/agentfacade connect 192.168.1.9          # → http://192.168.1.9:6450
/agentfacade connect 192.168.1.9:8000     # → http://192.168.1.9:8000
/agentfacade connect https://gw.example   # → https://gw.example
/agentfacade                              # 当前地址、来自哪一级、注册了几条模型
```

写进去的是 `~/.config/agentfacade/config.json`，也可以直接改它：

```json
{ "gateway": "http://192.168.1.9:6450" }
```

不想有文件就用环境变量，优先级高于上面那份：`PI_FACADE_GATEWAY`、`OPENCODE_FACADE_GATEWAY`、`DSH_FACADE_GATEWAY`，以及三者共用的 `FACADE_GATEWAY`。写错的地址会直接报错，不会悄悄退回默认值。

### 网关要密钥时

不配就不带鉴权（网关 public 模式）。要用密钥，任选一种，前面优先：

```text
PI_FACADE_API_KEY / OPENCODE_FACADE_API_KEY / DSH_FACADE_API_KEY   # 各自的
FACADE_API_KEY                                                     # 三者共用
~/.config/agentfacade/auth.json                                    # 落盘，形状见下
```

```text
/agentfacade key <token>     # 写进 auth.json（0600）、立刻生效、不回显 token
```

文件形状与 pi 自己的 `auth.json` 一致：

```json
{ "agentfacade": { "type": "api_key", "key": "…" } }
```

DeepSeek Harness 写进它配置的只有环境变量名（`apiKeyEnv`），密钥本身不进配置文件。

### 探活（pi，仅供参考）

探活只探网关本身是否存活，不逐个模型发请求：

```text
/agentfacade probe                  # 只问网关一次（列当前已注册的模型清单）
/agentfacade probe coder-a coder-b  # 列指定的模型名清单（判定仍是那一次）
```

| 状态 | 含义与下一步 |
| --- | --- |
| `ok` | 网关活着（`/health` 回 200 且 `status: "ok"`） |
| `auth` | 401/403，查密钥或权限 |
| `timeout` / `unreachable` | 超时 / 连不上，重试或查网关地址 |
| `cancelled` | 命令被取消，不是网关的错 |
| `unclassified` | 非 200 / 非 JSON / `status` 不是 `ok`，读详情原文（含 HTTP 码与截断摘要） |

命令一发出就先报进度，再发那一次请求；pi 若给得出取消信号，探活会跟着中断。

**探活只探网关本身是否存活，不代表某个模型此刻能不能用：网关活着不保证派单能成，网关没答上也不等于模型不可用。**

### 手动切换出站协议

三宿主默认走 responses（`openai-responses`，base `<网关>/openai/v1`）。要切别的协议，任选其一（前面优先）：

- 各宿主自己的配置面：pi 的 `PluginOptions.api`、opencode 的 `options.pkg`（协议包，如 `@opencode/ai/providers/anthropic`）、dsh 的插件配置 `api`。
- `~/.config/agentfacade/config.json` 顶层的 `"api"` 字段：`"openai-responses"`（默认）、`"openai-completions"`、`"anthropic-messages"`。写错的值会直接报错，不会悄悄退回默认。

旧版网关的 `GET /v1/models?dialect=openai` 目录口径不变，与出站协议无关。

### 模型清单自动同步

启动时拉一次，之后每 5 分钟一次：清单有增删才生效并记一行日志，拉不到就保留上一份。改间隔（下限 30 秒）：

```text
PI_FACADE_REFRESH_MS / OPENCODE_FACADE_REFRESH_MS / DSH_FACADE_REFRESH_MS
FACADE_REFRESH_MS
config.json 里的 { "refreshMs": 600000 }
```

## MCP 与 Web 工具

这个插件还会把网关上配好的 MCP 服务器同步进你正在用的 agent，并提供 web 搜索/抓取工具替代。两项功能各自独立开关，任一项写错只警告并关掉该功能，不影响模型同步。

- **MCP 服务器自动同步**：插件周期性拉取网关的 MCP 清单，新增的自动注册、消失的自动卸载、内容变了的自动更新；清单为空表示卸载本插件管过的全部服务器，拉取失败则保持现状。服务器实际连接走网关的 `/mcp/<服务器 id>`；网关开启鉴权时插件自动带上密钥。
- **Web 搜索/抓取**：搜索与网页抓取由网关完成，插件只是把当前 agent 里对应的工具接过去。pi 里注册为 `web_search`/`web_fetch` 工具；OpenCode 里覆盖同名的内置 `websearch`/`webfetch` 工具；DeepSeek Harness 里注册为 web provider 并选为当前项。各宿主的调用方式见它们各自的工具说明。

开关：`~/.config/agentfacade/config.json` 顶层的 `"mcp"` / `"web"` 布尔字段，宿主自己的插件选项（同名 `mcp` / `web` 字段）优先级更高。两者都没写时，pi 默认开启，OpenCode 与 DeepSeek Harness 默认关闭——后两者要手动把开关设为 `true` 才启用。写错的值（不是布尔）会警告并禁用对应功能。

```json
{ "gateway": "http://127.0.0.1:6450", "mcp": true, "web": false }
```
