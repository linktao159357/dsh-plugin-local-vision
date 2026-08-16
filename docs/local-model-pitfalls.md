# 本地模型接入 DeepSeek Harness 踩坑记录

> 背景：从 Cherry Studio + Claude Code 架构迁移到 DeepSeek Harness + LM Studio 的实战记录。
> 时间线：DeepSeek Harness 于 2026-08-13 转公测并开放 npm 插件生态（版本 `0.1.0-rc.x`），
> GitHub 代码层（issue/PR）暂不对外部开放，但插件层已经开门。
> 本记录按"服务层 → 接入层 → 脚本层 → 协议层"四层组织，每条都是真实踩过的。

---

## 1. LM Studio 服务层

### 1.1 端口与 Base URL

- LM Studio 本地服务默认监听 `http://127.0.0.1:1234`，API 前缀是 `/v1`（OpenAI 兼容）。
- 完整端点：`POST http://127.0.0.1:1234/v1/chat/completions`。
- **坑**：配置里写错 base URL（漏 `/v1`、写成 1235、写了别的 IP）→ 一律 `404` 或 `ECONNREFUSED`。
- **对策**：先在浏览器/探针里单独验证端点，再配进插件。

### 1.2 API key（开发者模式）

- **坑**：LM Studio 默认不开鉴权；`/v1/chat/completions` 直接裸调也能通——但 dsh/Claude Code 等客户端要求带 key。
- 需要在 LM Studio 的 **Developer（开发者）** 设置里开启，生成 `sk-lm-...` 格式的 key。
- **症状**：`401 Unauthorized` = key 错/没开开发者模式。
- **对策**：key 走环境变量（`LMSTUDIO_API_KEY`），**永远不要硬编码进技能/插件/仓库**。

### 1.3 模型 ID 必须精确匹配

- **坑**：界面显示的"模型名"（如 `Qwen3-VL-8B-Instruct`）≠ API 里的模型 ID（如 `qwen3-vl-8b-instruct-abliterated-v2.0`）。
- 模型 ID 大小写敏感、带完整变体后缀（`-abliterated-v2.0`、`-Q4_K_M` 等）。写错 → `400`（model not found）。
- **对策**：在 LM Studio 开发者文档或 `/v1/models` 里复制**精确 ID**，别手打。

### 1.4 系统代理拦截 localhost

- **坑**：机器挂了全局代理（Clash 等）时，客户端可能把 `127.0.0.1` 也交给代理，导致连不上本地服务，或走了代理的 DNS。
- **对策**：Python 用 `httpx.Client(trust_env=False)` 绕过；Node 原生 fetch 不受系统代理影响；
  或在代理规则里给 `127.0.0.1` / `localhost` 加直连（NO_PROXY）。

---

## 2. dsh 接入层

### 2.1 视觉模型与主模型分开路由

- dsh 的模型设置里，主对话模型和"视觉（本地）"是分开配置的。
- **坑**：只在设置里切了主模型，视觉任务仍然走主模型 → 图片任务失败或答非所问。
- **对策**：在 dsh 设置里把视觉模型显式选为 LM Studio 的 `qwen3-vl-8b-instruct-abliterated-v2.0`（本地）。

### 2.2 dsh 里直接拖图失败 → Windows OCR 兜底 → local-vision 方案

真实排查过程：

1. 在 dsh UI 里拖图测试 → 报错（多模态通道未打通）。
2. 紧急时用 **Windows 自带 OCR** 兜底（读任务管理器等纯文字截图还能用）。
3. 最终方案：**local-vision 技能/插件**，绕开 UI 拖图，让 agent 拿图片路径直接调 LM Studio 视觉端点。
4. 判别实验结论：不是模型不支持视觉，是 **UI 多模态通道**没通；走 API 直连即好。

- **教训**：本地多模态问题先分清是"UI/通道层"还是"模型层"，别一上来就换模型。

### 2.3 截图分析工作流

- 常用流程："找最新截图 → 视觉模型分析"。截图目录按时间命名（`屏幕截图 2026-08-14 122732.png`），
  按文件名排序即可取最新。
- **坑**：截图目录可能有几百张，盲扫每张都过视觉模型 = 烧时间烧 token。
- **对策**：先按时间/内容特征缩小范围，再让视觉模型精读；不确定就问用户要具体文件路径。

---

## 3. 脚本/工具层

### 3.1 Python venv 路径硬编码（最脆弱的坑）

- 最初 SKILL.md 里硬编码了一个 **Cherry Studio 的 agent 工具 venv 绝对路径**：
  `D:\AppData\Roaming\CherryStudio\Data\Agents\...\lmstudio-vision\.venv\Scripts\python.exe`。
- 问题：① 换机器/换软件就废；② 路径是别人软件的内部目录，随时可能被清理；③ 无法分发。
- **对策**：脚本本身参数化（读环境变量），解释器路径由调用方提供；
  本插件默认**纯 Node 后端（零依赖）**，Python 只作为可选的"带压缩"后端。

### 3.2 中文路径/空格 + 引号地狱

- Windows 路径常含中文与空格（`C:\Users\Magicart\Pictures\Screenshots\屏幕截图 2026-08-14 xxx.png`）。
- **坑 1**：命令行传参时引号处理不当 → 参数错位。
- **坑 2（实测）**：pwsh 封装会把**双引号剥掉**，`node -e` 里的 JS 字符串直接炸（`require(fs)` 变 `require(fs)`）。
- **坑 3（实测）**：一次并行发起两个 python 视觉调用时，其中一个把**图片路径当成了脚本**执行，
  报 `SyntaxError: Non-UTF-8 code starting with '\x89'`（PNG 魔数被当代码）——参数被吞了一个。
- **对策**：① 用脚本文件而不是内联 `-e`；② 参数走变量/数组（PowerShell splat），不依赖内层引号；
  ③ 重调用顺序执行，别并行；④ Node 后端用 `spawn` 数组传参，天然避开 shell 引号问题。

### 3.3 图片太大 → 上下文爆炸

- **症状**：`400`（context/图像 token 超限），或模型"看不见"细节。
- 原因：本地 VL 模型上下文有限，超大截图（4K、多屏）编码后的图像 token 会撑爆。
- **对策**：Python 后端自动缩放（最长边 ≤2048px、JPEG q88）；
  Node 后端无缩放，设 `maxBytes` 上限（默认 10MB）超限报错并提示。

### 3.4 超时

- 本地 VL 推理慢（8B 模型 + 大图，一次可能几十秒到几分钟）。
- **症状**：`timeout` / 请求被掐断。
- **对策**：超时给足（脚本 `timeout=600`，插件默认 `timeoutMs=600000`），再配 dsh 的工具调用超时策略。

### 3.5 输出编码

- Windows 控制台默认 GBK，Python 打印中文可能 `UnicodeEncodeError`。
- **对策**：设 `PYTHONIOENCODING=utf-8`（插件 spawn 时已注入）。

---

## 4. 协议层：为什么本地模型在"Claude Code 架构"下调不了工具

这是整个迁移最核心的一课。

### 4.1 工具调用是"格式绑定"的，不是通用的

同样的模型、同样的本地服务，换一套工具调用格式就"失灵"——因为模型是**按训练时的格式**输出工具调用的。

### 4.2 两套协议的结构差异

| | OpenAI 兼容（dsh / LM Studio `/v1/chat/completions`） | Anthropic（Claude Code / `/v1/messages`） |
|---|---|---|
| 工具声明 | `tools[].parameters`（JSON Schema） | `tools[].input_schema` |
| 模型输出 | `tool_calls[]`（`arguments` 是 JSON 字符串） | 内容块 `tool_use`（`input` 是对象） |
| 结果回填 | 独立 `role: "tool"` 消息 | `tool_result` 块放在**下一条 user 消息**里 |
| 流式 | `delta.tool_calls`（带 `index` 拼装） | `content_block_delta` |
| 附加 | 无 | 巨型系统提示词 + extended thinking 块 |

### 4.3 为什么官方 Qwen 在 Cherry Studio 的 Claude Code 架构下调不了工具

- Cherry Studio 的 Claude Code 模式 = 内嵌官方 Claude Code CLI，走 **Anthropic Messages API** 格式，
  接到本地服务（LM Studio 的 `/v1/messages` 兼容端点）。
- 官方 Qwen instruct 模型是按 **OpenAI 式/自家原生 function calling** 训练的，没练 Anthropic 的 `tool_use` 格式；
  服务器把 Anthropic 请求翻译成模型原生格式时对不上 → 表现为：
  - 模型把工具调用当普通文本输出（不执行）；
  - 或输出原始 XML/特殊 token，客户端不识别；
  - 或 `400` 格式错误。
- 而 **dsh/harness 走 OpenAI 兼容通道**（正是官方 Qwen 训练过的格式）→ 同样模型、同样本地服务，**工具调用正常**。
- 社区真实案例：LM Studio bug tracker 的 [qwen3.5-35b + Claude Code 400](https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/1590)、
  Ollama 的 [原始 JSON 不执行工具](https://github.com/ollama/ollama/issues/15529)、
  Cherry Studio 的 [Claude Code 与 Qwen 不兼容](https://github.com/CherryHQ/cherry-studio/issues/10970)。

### 4.4 结论

- **本地模型优先走 OpenAI 兼容通道**——这是事实标准，生态支持最全。
- 非要用 Claude Code 模式接本地模型：加一层 Anthropic→OpenAI 的转换代理
  （claude-code-router / LiteLLM / PaiSwitch 等），并关掉 extended thinking。
- "谁兼容更多模型"是客户端工具循环的工程问题，不是模型能力问题。

---

## 5. 症状 → 原因 → 解法 速查表

| 症状 | 原因 | 解法 |
|---|---|---|
| `ECONNREFUSED` | LM Studio 没开/端口不对 | 启动 LM Studio，核对 1234 端口 |
| `401` | API key 错/开发者模式没开 | 开启 Developer 模式，重新生成 key |
| `400` model not found | 模型 ID 不精确 | 从 `/v1/models` 复制精确 ID |
| `404` | base URL 路径不对 | 确认 `/v1/chat/completions` 前缀 |
| 连不上 localhost | 系统代理拦截 | trust_env=False / NO_PROXY 直连 |
| UI 拖图失败 | UI 多模态通道问题 | 走 API 直连（本插件）；Windows OCR 可兜底 |
| 图片超限/400 | 图太大撑爆上下文 | 缩放压缩（Python 后端）或降 maxBytes |
| 中文乱码/编码错误 | 控制台 GBK | PYTHONIOENCODING=utf-8 |
| 参数错位/把图片当脚本 | 引号地狱/并行调用 | 脚本文件传参、顺序执行、spawn 数组传参 |
| 工具调不出来（Claude Code 模式） | 协议格式不匹配 | 换 OpenAI 兼容通道或加转换代理 |

---

## 6. 教训总结

1. **先分清楚故障层**：服务层（LM Studio）→ 接入层（dsh/UI）→ 脚本层（命令/编码）→ 协议层（API 格式）。
   每层都有独立的坑，别一上来就怀疑模型。
2. **不硬编码任何环境特定值**：venv 路径、API key、模型显示名——全部参数化。
3. **工具调用是格式绑定的**：本地模型能用与否，先看客户端走的是哪套协议。
4. **Windows 上引号是魔鬼**：长命令、中文路径、并行调用，尽量走脚本文件 + 数组传参。
5. **时间戳命名截图 + 先缩范围再精读**：视觉任务别盲扫。
