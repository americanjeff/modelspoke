[![npm version](https://img.shields.io/npm/v/modelspoke)](https://www.npmjs.com/package/modelspoke)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

![modelspoke logo (dark mode)](assets/logo/bubble-wheel-hollow-3-white-88.png) ![modelspoke logo](assets/logo/bubble-wheel-hollow-3-88.png)

# modelspoke

[English](README.md) | 中文

一个 DeepSeek Harness 插件，管理到本地 OpenAI 兼容模型服务器的连接。
dsh 内置的自定义 provider 设置已经覆盖了基础 — 设置表单、模型列表发现，
以及逐模型的能力字段（上下文窗口、最大输出 tokens、图像输入、推理强度）。
但内置的拉取只解析通用的列表格式，读不到这些字段背后的能力数据：本地
服务器以各自专属的形态发布它们 — llama-swap 的能力块、Ollama 的 API
扩展、llama.cpp 的 `/props`、LM Studio 的逐模型枚举强度列表。
Modelspoke 读的正是这些，剩下的由内置预设补齐，结果仍可在设置卡片或
配置文件中编辑。

## 功能

**llama-swap 与 Ollama 一等支持**

llama-swap 这个路由器强烈推荐本地模型收藏家使用 — 它可以作为模型能力跨
harness 的事实来源。modelspoke 理解 llama-swap 在其扩展的 OpenAI 兼容
端点上附加的能力数据。能力发现也支持 Ollama 的 API 扩展。

**常见模型的预设**

为了照顾没有完整能力发现的端点（例如 llama-server、vLLM、sglang），
modelspoke 内置了一张常见基础模型的能力表，供初始配置使用。

**功能完整的设置界面**

设置界面易于使用，覆盖所有日常字段（深层模板契约字段 — `compat` —
保留在文件里手工编辑）。可以覆盖预设和发现到的能力，并为同一个底层模型
维护多份设置配置。

**推理强度级别**

内置设置允许你逐个模型手工声明推理级别。Modelspoke 可以从服务器发现
支持的强度级别 — LM Studio 的逐模型枚举列表、llama.cpp 的聊天模板探测、
Ollama 的能力标志、llama-swap 的手写元数据 — 并允许自定义从 UI 强度设置
到模型支持取值的映射。映射
默认隐藏在 **Override effort map**（覆盖强度映射）勾选项后面 — 运行时
默认映射（服务器发现，否则预设）提供级别，勾选后显示以该默认映射为种子
的编辑器；线上会忽略的取值行被固定为级别本身（`off → off`）。运行时
默认映射还会**坍缩到最接近的对应关系**：会话强度菜单对模型的每个不同
取值只提供一个 UI 级别（映射带有该取值的拼写时就是那个级别），重复
行为的选项不会出现 — 编辑器的种子也是同一份坍缩映射，完整级别词汇
仍然可供补填其余级别。

**图像输入**

内置设置拉取的模型列表不携带任何模态信息，因此图像输入又是一个需要
自己知道并手工填写的字段。Modelspoke 可以发现图像输入能力，也可以让你
手动指定。dsh 原生的在会话聊天中渲染 `read_image` 工具的内联结果 ——
modelspoke 的角色是标出哪些模型能够接收图像。

## 安装与设置

前提：带有 `dsh plugin` 命令的 dsh **0.1.7** 或更新（已在 0.2.1 线上完成 e2e 验证）。

1. **安装：** dsh 使用一个叫 pnpm 的工具来安装插件。如果你还没有安装它，
   先安装：

   ```console
   npm install --global pnpm
   ```

   然后在你要使用本地模型的每个 profile 中运行一条命令：

   ```console
   dsh plugin --profile web add modelspoke
   dsh plugin --profile headless add modelspoke
   ```

2. **如果 dsh 正在运行，重启它**，让它加载新插件。

3. **打开 Modelspoke 设置卡片。** 在 dsh web UI 中，在左侧栏选择
   **Plugins**，在 Installed 分组中打开 **modelspoke** 行 —— Modelspoke
   卡片渲染在其 bundle 详情页上，然后 **+ Add provider**：

   ![Settings → Plugins → Modelspoke 卡片 — 提供方行与提供方卡片](docs/screenshots/modelspoke-01-section.png)

4. **把它指向你的服务器。** 设置提供方的名称、基础 URL、
   存放 API 密钥的*环境变量名*（无密钥的本地服务器可省略 —
   此时不发送认证头）— 然后用卡片的 **Apply** 按钮提交。模型拉取成功后，
   该行状态点变绿。

5. **在你想配置的地方做每模型配置。** 展开一个提供方会拉取它的模型
   列表；每个模型行有一个箭头，展开可编辑的详情（上下文窗口、最大
   输出 tokens、图像输入、推理强度、默认强度 — 强度映射本身藏在详情的
   **Override effort map** 勾选项后面，默认隐藏）：

   ![提供方卡片内某模型的可编辑详情](docs/screenshots/modelspoke-02-detail.png)

   模型列表就是策展 — 只有列在列表里的模型才会被 agent 寻址；
   清空一个详情字段会把它释放回解析链条。勾选 **Override effort map**
   会显示强度映射编辑器，以运行时默认映射为种子 — 坍缩到最接近的对应
   关系（每个不同模型取值只提供一个 UI 级别，会话菜单不会出现重复行为的
   选项）— 线上会忽略的取值行被固定为级别本身，不可设置：

   ![Override effort map 勾选后显示的强度映射编辑器](docs/screenshots/modelspoke-03-override.png)

## 附录

- [docs/usage.zh.md](docs/usage.zh.md) — 安装之后使用 modelspoke：解析
  链条、每模型详情、nothink 模型、图像、配置文件形状
- [docs/preset-authoring.zh.md](docs/preset-authoring.zh.md) — 从工件中
  的模板编写模型预设（`preset-draft` / `drift-check` 工作流）
- [docs/llama-swap-setup.zh.md](docs/llama-swap-setup.zh.md) — 最小
  llama-swap 设置，以及 modelspoke 如何读取 llama-swap 的扩展端点
- [docs/design.md](docs/design.md) — 架构与决策（仅英文）
- [docs/provider-details.md](docs/provider-details.md) — 提供方参考：五个
  后端的选型理由、各能力值的来源、每提供方的差异（仅英文）
- [docs/dsh-plugin-guidance.md](docs/dsh-plugin-guidance.md) — 与 dsh
  集成：适配器注册契约、Web UI 半边、settings 写入、read_image 工具视图历史
  （仅英文）
