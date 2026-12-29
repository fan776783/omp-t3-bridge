# 验证与排错

先按[安装说明](../README.md)执行 `npm ci --ignore-scripts` 和 `npm run build:windows`。命令在项目根目录运行。Windows 集成测试使用 Node.js 22.13 以上版本和已安装的 T3 Code Beta。开发时使用的组合为 Node.js 24、T3 Code Beta 0.1.18 和 OMP 19.8.14。

## 本地回归

```powershell
npm test
.\build\omp-t3.exe --check
npm run smoke:windows
npm run smoke:windows -- --native
npm run smoke:windows -- --settlement --worktree
npm run smoke:policy
```

| 命令或参数 | 检查范围 |
| --- | --- |
| `npm test` | 串行执行单测和进程测试，使用临时缓存及状态目录 |
| `--check` | 真实 OMP 版本、模型发现、T3 启动参数和 RPC 约定。使用当前配置档，不发送聊天请求 |
| `smoke:windows` | 启动安装版 T3 的 CLI 和 OMP，通过本机回环模型检查表单、审批、技能、大回复、重试、压缩、异常退出 |
| `npm run smoke:windows -- --controls` | 单独排查会话控制时的快捷命令。上面的基础测试已覆盖分支切换、断线恢复、队列、旁问、状态和子任务卡片。子任务使用事件回放 |
| `--native` | 配置档、两个版本切换、更新识别、模型列表、工具挂载、记忆、学习、检查点、上下文、待办、图片和文件差异 |
| `--settlement --worktree` | 缺少结束事件时的恢复、下一轮、自动标题和分支命名。Git 基线只存在于临时目录。省略 `--worktree` 可跳过分支测试 |
| `smoke:policy` | 用真实 OMP、T3 扩展副本和模拟 MCP 端点验证显式配置的允许和拒绝规则。不会开启实际子任务 |

集成脚本默认查找 `%LOCALAPPDATA%\Programs\t3code\T3 Code (Beta).exe`，通过 `--base-dir` 和 `T3CODE_HOME` 隔离数据。每次运行生成临时项目、会话、缓存和测试提供方，结束时关闭测试进程并移除临时目录。普通集成测试使用临时 OMP 配置档，真实模型测试使用现有登录。建议按顺序运行各组。

## 可选的真实模型测试

使用 `/omp models` 里实际可用的原生 `provider/model` 替换示例。该命令会使用相应账户额度，发送两轮不需要调用工具的简短测试消息，并校验第二轮能否引用第一轮的结果。

```powershell
npm run smoke:windows -- --live-model provider/model
```

环境变量 `OMPT3_EDITION=lite` 可覆盖本次真实模型测试的配置。普通回环测试自行设置配置档，不依赖桌面提供方的环境变量。

## 上游兼容问题与测试入口

以下编号链接到上游仓库，表内描述本桥接的行为。

| 问题 | 处理方式 | 集成测试 |
| --- | --- | --- |
| [#9](https://github.com/hashangit/omp-t3/issues/9) 无工具短任务 | 标题和分支命名不注入工具、策略扩展或委托提示 | `--settlement --worktree` |
| [#10](https://github.com/hashangit/omp-t3/issues/10)、[#17](https://github.com/hashangit/omp-t3/issues/17) 缺少结束事件 | 收到已结束的 `prompt_result` 后探测 OMP 状态。新轮次、中断和仍在运行的任务会取消旧检查。保留超时恢复 | `--settlement` |
| [#11](https://github.com/hashangit/omp-t3/issues/11) 特殊换行符 | 只按 LF 分帧，保留 U+2028 和 U+2029 | `--controls` |
| [#13](https://github.com/hashangit/omp-t3/issues/13) 原地压缩显示失败 | 对明确成功但缺少结果的 `shake` 和 `spotlight` 补齐结果对象，保留失败、重试和取消状态 | `--controls`、`test/settlement.test.js` |
| [#15](https://github.com/hashangit/omp-t3/issues/15) 内部通知混入聊天 | 向 Pi 转发时过滤 OMP 内部 `custom/async-result`，保留用户通知和模型上下文 | `--controls` |

## 常见情况

- **找不到 OMP**。设置 `OMP_PATH` 为实际可执行文件。T3 和终端继承的 PATH 可能不同。
- **T3 把 OMP 当作官方 Pi 提示更新**。核对所选文件是生成的 `build/omp-t3`（Windows 为 `build\omp-t3.exe`），不要直接指向 `bin/omp-t3`，并确认同目录存在 `package.json` 和 `export-html`。关闭使用该文件的进程后重新执行 `npm run build`（Windows 为 `npm run build:windows`），再刷新提供方。
- **没有可用模型**。先用相同配置档登录 OMP，核对 `--profile`、`--config` 和选择器筛选条件。模型列表可能包含私有服务地址，排障时请只分享必要的脱敏信息。
- **扩展启动记录为空**。全新配置档还没有历史记录，首次自检可能提示 `Extension deferral`。请检查其他启动和 RPC 项是否通过。
- **扩展适配失败**。T3 内置扩展发生变化时，如果设置了模型策略，桥接会拒绝无法执行该策略的启动。保留策略设置，检查 T3 和 OMP 版本以及适配测试结果。
