# thinking-xray

**Claude Code 思考透视侧边栏插件**：基于 Claude Code 原生函数钩子（Mods API，适用于 Claude Code 2.1.335+），在对话旁的侧边栏中**实时流式展示主智能体、普通子智能体、队友以及 Workflow 子智能体的思考过程与工具调用**，内置**自选多语言互译**与**自定义 API / Key / 模型配置**。

不再黑箱编程：每一段推理过程、谁在思考、思考到哪一步、用了什么模型与工具，都能在桌面端（Claude Desktop Code tab）、终端、VS Code 或移动端右侧面板实时查看。

## 核心特性

- **实时流式思考透视**：监听 `turn.step` 流式响应与 `session.append` 持久化响应，实时捕获并渲染 `thinking` 块与工具调用；最新 / 正在流式输出的思考自动置顶并展开。
- **全类型子智能体覆盖**：支持主智能体、普通子智能体、队友以及本地 Workflow 子智能体（通过 `agent.spawn` 识别 `WF#N` 标签）；支持按智能体标签筛选、`含工具 / 仅思考`、`全部展开 / 仅展最新`、`清空`。
- **桌面端最小化 Widget**：最小化为 widget 时展示当前思考中的智能体数量与最新思考摘要（已翻译时优先展示译文摘要）。
- **自选语言互译**：
  - 支持 `自动检测 / 简体中文 / 繁體中文 / English / 日本語 / 한국어 / Français / Deutsch / Español / Русский` 任意互译，支持 `⇄` 一键互换源/目标语言。
  - 单条 `译 / 重译 / 重试`、可见区批量 `全译(N)`、以及后台 `自动译:开/关`（不阻塞模型流）。
  - 三种显示模式循环切换：`显示:双语` / `显示:仅译` / `显示:原文`；语言与显示偏好跨会话持久化。
- **自定义翻译 API / Key / 模型**：
  - **内置模型**（默认）：复用当前 Claude Code 会话模型（优先 `haiku`，若报错自动回退会话模型），零额外密钥。
  - **OpenAI 兼容**：任意 `/chat/completions` 兼容服务（OpenAI、DeepSeek、OpenRouter、Ollama、vLLM、Azure OpenAI 等），自动适配 `o1/o3/o4/gpt-5` 推理模型的 `max_completion_tokens`，支持剥离 `<think>...</think>` 推理标签。
  - **Anthropic 兼容**：任意 `/v1/messages` 兼容服务或中转网关。
  - 支持面板内填写 API 地址、API Key、模型名称，并提供 `测试连接`、`清除 Key`、`恢复默认`。
- **安全与隐私设计**：
  - 面板内填写的 API Key **仅保存在当前会话内存**，不写入明文 `$.store`、不进入 `$.state` 与会话记录、不回填到 `Input.value` 渲染树；跨会话密钥链托管可通过 `claude plugin configure thinking-xray --values-stdin`（`apiKey` 带 `sensitive: true`）交由系统密钥链保存。
  - 公网 API 强制 `https://`（仅 `localhost` / `127.0.0.1` / 局域网允许 `http://`），禁止 URL 内嵌凭据或查询参数传递凭据，禁用 3xx 自动重定向，防 CRLF 请求头注入，跨源切换地址自动清空旧运行期 Key，错误与上游响应自动脱敏。

## 安装

### 方式一：Claude Code 终端 CLI（推荐）

```bash
/plugin install thinking-xray --marketplace miku1130/thinking-xray
```

或通过命令行：

```bash
claude plugin install thinking-xray --marketplace miku1130/thinking-xray
```

安装后，所有本地会话（包括 Claude Desktop App 的 Code tab）在**新开会话**或执行 `/reload-plugins` / 重启后自动加载，侧边栏会自动打开；关闭后可随时输入 `/thinking` 重新打开。

### 方式二：Claude Desktop App 界面

在桌面端点击输入框旁 `+` → `Plugins` → `Add marketplace` 填入 `miku1130/thinking-xray` → 添加 `thinking-xray`。

### 方式三：本地目录加载（无需安装）

```bash
claude --plugin-dir /path/to/thinking-xray
```

## 使用说明

1. 启动会话后，右侧自动出现 **「思考透视」** 面板（如已关闭，发送 `/thinking` 重新打开）。
2. 发送任务后，主智能体与各子智能体 / Workflow 子智能体的思考过程实时显示，最新内容置顶。
3. 翻译操作：
   - 顶栏选择 `源` 与 `译` 目标语言（点 `⇄` 互换）；
   - 点击任意思考卡片右上角 `译` 按需翻译，或点顶栏 `全译(N)` 批量翻译，或开启 `自动译`；
   - 点击 `显示:双语 / 仅译 / 原文` 切换译文与原文展示方式。
4. 自定义翻译 API：
   - 点击顶栏 `⚙ API` 展开配置面板，选择 `内置模型 / OpenAI 兼容 / Anthropic 兼容`；
   - 填写 `API 地址`（如 `https://api.deepseek.com` 或 `http://127.0.0.1:11434/v1`）、`API Key`、`模型名称`（如 `deepseek-chat` / `gpt-4o-mini` / `claude-haiku-4-5`）；
   - 点击 `测试连接` 验证后 `保存配置` 生效。
5. 通过系统密钥链跨会话托管 API Key（可选）：

```bash
echo '{"apiKey":"your-key-here","apiMode":"openai","apiBaseUrl":"https://api.openai.com/v1","apiModel":"gpt-4o-mini"}' | claude plugin configure thinking-xray --values-stdin
```

## 开发与测试

要求 Claude Code 2.1.335+（使用其内置 Function Hooks API）：

```bash
# 校验插件清单与模块契约
claude plugin validate /path/to/thinking-xray

# 运行内置单元测试（10 项测试覆盖流式捕获、子智能体/Workflow、翻译、API 配置、安全边界与兼容）
claude plugin test /path/to/thinking-xray
```

## 已知限制

- `turn.step` 与 `session.append` 只能读取 API 实际返回给 Claude Code 的 `thinking` 内容（若上游或设置屏蔽/脱敏了思考块，插件无法还原未返回的原文）。
- 侧边栏为控制状态与渲染体积，单条思考最多保留首尾 1,800 字，单条译文最多 1,800 字；完整 JSONL 原文始终保留在本地会话记录中。
- 非本地回环或局域网地址只允许 `https://`；如部署在内网自定义域名使用 `http://`，可改用本机反代或 HTTPS。
- 使用 Claude Code 2.1.335 的 Early Access 函数钩子 API，未来大版本更新若接口变更可能需要适配。

## 交流群

欢迎加入 QQ 交流群，一起交流 Claude Code 思考透视插件的使用体验、自定义翻译 API 配置与开发建议：

- **QQ 群号**：`1076144676`
- **一键加群**：[点击链接加入 QQ 群 1076144676](https://qm.qq.com/q/ooM4vJfKV2)

[![加入 QQ 群 1076144676](https://img.shields.io/badge/QQ%E7%BE%A4-1076144676-39C5BB?style=for-the-badge&logo=qq&logoColor=white&labelColor=0D1117)](https://qm.qq.com/q/ooM4vJfKV2)

## License

[MIT](./LICENSE)
