# 在 T3 Code 使用 OMP

[安装与启动](../README.md) · [验证与排错](testing.md)

## 配置与模型

T3 的单个 Pi 提供方可以使用 `--profile work` 和可重复的 `--config <文件>`。在 T3 里给带空格的路径加双引号。标准版先加载内置预设，再应用显式配置。精简版只跳过内置预设。通过 `/omp config` 核对当前配置，`/omp models @` 查看模型角色，`/omp models --page 2 openai-codex/` 按来源翻页。

| `OMPT3_PICKER_NAMES` | 名称示例 | 来源 |
| --- | --- | --- |
| `codex` | GPT-6.3 Astra | Codex |
| `fit`（Windows 默认） | GPT6.3Astra | Codex |
| `full`（其他系统默认） | GPT-6.3 Astra | openai-codex |
| `compact` | 6.3 Astra | openai-codex |

单个 Pi 实例推荐 `codex`。快捷键和选中标记仍占据较多空间时，可用 `fit` 缩短部分长名称。T3 用来源组成选择键，切换别名后旧收藏可能需要重选。若已有同名提供方或子模型规则限定了来源，桥接保留真实来源。`OMPT3_PICKER_EXCLUDE` 接受以逗号分隔的 `provider/id` 模式和 `*` 通配符，仅筛选界面列表，不能用于限制访问。

## 常用命令

| 操作 | 在普通聊天里输入 |
| --- | --- |
| 查看状态、帮助与工具 | `/omp`、`/omp help`、`/omp tools` |
| 查看用量、上下文与手动压缩 | `/omp stats`、`/context`、`/compact` |
| 查看可用记忆和上下文工具 | `/omp memory`，只显示能力状态 |
| 计划、目标和待办 | `/plan`、`/goal show`、`/omp todo`、`/omp todo edit`。编辑后确认才保存 |
| 旁问和追问 | `/btw 问题`、`/btw + 追问`、`/omp topics`、`/btw +? 问题` |
| 使用技能 | 输入 `$技能名` 选择 OMP 公布的技能 |
| 检查顾问、长上下文和任务 | `/advisor status`、`/extended-context status`、`/jobs` |

命令和能力以 OMP 实际公布的目录为准。`/omp tools` 的“直接”表示模型能看到工具定义，“命令”表示 OMP 将工具挂载到 shell。使用时仍受权限和审批约束。T3 的 Pi 驱动可能在启动前拒绝宿主专用的 Plan 模式，在普通聊天中可用 OMP 的 `/plan`。

## 记忆、技能和检查点

标准版的[预设](../assets/omp-native-local.yml)使用 Mnemopi 本地存储，按项目区分记忆。可以直接用自然语言请求模型使用相应工具。

| 目标 | OMP 工具及作用 |
| --- | --- |
| 记录项目约定 | `retain` 保存，`recall` 检索，`reflect` 总结，`memory_edit` 修订 |
| 保存验证过的流程 | `learn` 记录经验，`manage_skill` 管理技能。同一配置档下的其他项目可能看到受管技能 |
| 探索后只留下结论 | 同一轮内先 `checkpoint`，再用 `rewind` 保留简短报告。磁盘文件不会回滚 |
| 延续长任务 | `context_notes` 记录进度，`new_context` 请求新的模型上下文。保留范围由 OMP 的压缩配置决定 |

显式读取的记忆和技能可以进入模型上下文。不要写入密码、令牌或验证码。若另外指定了远程记忆服务，数据流向由该服务和 OMP 配置决定。

## 会话树与旁问

在一轮结束后发 `/tree label . 起点`。继续提问后用 `/tree go @起点` 返回标记，从这里提出新问题即可形成分支。`/tree pick` 可以点选节点，`/tree path`、`/tree marks` 和 `/tree leaves` 分别查看当前路径、标签和末端。`/tree back` 与 `/tree forward` 可以来回跳转。

跳转只改变 OMP 使用的上下文，T3 时间线、文件和 Git 状态保持原样。已保存会话的前后跳转记录每个方向最多 32 个节点编号，存放在 `$XDG_STATE_HOME/omp-t3/navigation`，默认根目录为 `~/.local/state`。设置 `OMPT3_TREE_HISTORY=0` 可以只用内存。旁问单独保留历史，回复不会自动进入主模型上下文，T3 仍会显示已发消息。

## 生成中的操作

空闲时输入 `/queue`。生成中请用 T3 的 **Steer（即时引导）** 发送下表中的普通文本。还留在 T3 队列、尚未交给 OMP 的消息仍需在 T3 中管理。

| 即时引导 | 作用 |
| --- | --- |
| `omp:queue`、`omp:queue pick` | 查看队列编号和长度，或点选消息 |
| `omp:queue follow 稍后检查文档` | 追加一条后续消息 |
| `omp:queue steer 先核对差异` | 按 OMP 的引导策略尽早处理 |
| `omp:queue remove F1`、`omp:queue promote F1` | 撤回一条消息，或把它提升为引导。队列变化后请重新获取编号 |
| `omp:btw 问题`、`omp:btw cancel` | 并行旁问或取消旁问。一次限一个 |
| `omp:status`、`omp:tools`、`omp:memory`、`omp:config`、`omp:todo` | 查看当前状态 |

撤回后 T3 原消息仍可见。消息重名或编号失效时，桥接拒绝操作。空闲时可用 `/queue mode steer one`、`/queue mode follow all` 或 `/queue mode interrupt wait` 调整当前连接的投递方式。

## 委托与权限

默认使用 T3 的 `delegate_task`。默认不限制子任务使用的模型。需要限制时设置 `OMPT3_SUBAGENT_ALLOWED_MODELS` 或 `OMPT3_SUBAGENT_DISALLOWED_MODELS`，值为逗号分隔的模型 ID，支持 `*` 通配。设置任意一项后，子任务必须显式指定目标模型，拒绝规则优先。标准版和精简版使用相同的模型策略，原生 `task` 默认受限。T3 用 `--no-tools` 生成标题等短文本时不会加载策略扩展，启用模型策略时，同时指定 `task` 会被拒绝。

当 OMP 上报子任务事件时，桥接将其显示为 Pi 卡片。用 `/omp agents`、`/omp agents tree`、`/omp agents recent`、`/omp agents history` 或 `/omp agents pick` 查看进度和统计。生成中用 `omp:agents` 查询，`omp:agents stop ID` 需要确认。缺少 T3 线程 ID 的原生卡片不能跳转到独立线程。`OMPT3_SUBAGENT_CARDS=0` 使用紧凑工具行。

表单逐题显示，支持多选分页、输入、数字校验和多选项审批。保密字段会取消，登录请在 OMP 完成。完整终端组件、语音交互和自定义面板依赖宿主支持。可用 `OMPT3_WIDGET_KEYS` 指定最多四个可信的纯文字状态组件，键名以逗号分隔，默认不映射。
