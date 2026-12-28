# OMP T3 Bridge

在 T3 Code 中用一个 Pi 提供方运行 [Oh My Pi](https://github.com/can1357/oh-my-pi)（OMP）。桥接程序通过标准输入输出转换 T3 的 Pi 请求和 OMP 的 `rpc-ui` 事件。模型和登录由 OMP 管理。

## 快速开始

准备好 T3 Code、已登录且可用的 OMP、Node.js 和 npm。建议使用 Node.js 24。Windows 启动器用系统的 .NET Framework 4.x C# 编译器构建。请先将源码放在长期使用的目录中，再执行以下命令。

### macOS / Linux

```bash
npm ci --ignore-scripts
npm run build
./build/omp-t3 --check
```

### Windows（PowerShell）

```powershell
npm ci --ignore-scripts
npm run build:windows
.\build\omp-t3.exe --check
```

1. 在 T3 Code 的「设置 → 智能体提供方」添加一个 **Pi** 实例，或复用已有实例。名称填 **OMP**。
2. 在「命令」填构建时输出的 `build/omp-t3`（Windows 为 `build\omp-t3.exe`）**绝对路径**。请勿直接填写 `bin/omp-t3`，否则缺少同目录标记文件会被 T3 误识别为官方 Pi 并提示更新。参数留空；使用命名配置档时可填 `--profile work`。
3. 要在选择器中保留完整 GPT 名称，并将来源缩为 `Codex`，请在这个提供方的环境变量中填写 `OMPT3_PICKER_NAMES=codex`。
4. 刷新提供方，选择模型。在普通聊天里输入 `/omp`、`/omp tools` 和 `/omp memory` 检查状态。

找不到 OMP 时，将该提供方的 `OMP_PATH` 设为真实 `omp`（Windows 为 `omp.exe`）的完整路径。启动器记录构建时的 Node 和源码位置，移动目录或更换 Node 路径后需要重新构建。保留项目目录、`node_modules` 和整个 `build` 目录。`build/package.json` 与 `build/export-html` 供 T3 识别第三方 Pi 发行版。

## 一个提供方，两种配置

| `OMPT3_EDITION` | 行为 |
| --- | --- |
| 未设置、留空或 `standard` | 默认标准版，加载[本地预设](assets/omp-native-local.yml)，启用项目记忆、学习工具、检查点和实验性上下文管理 |
| `lite` | 精简版，跳过内置预设，继续读取用户自己的 OMP 配置 |

切换后重新连接提供方。可用 `--config <文件>` 叠加自定义设置。两种配置都沿用已有审批和模型限制。标准版默认关闭自动提取记忆、自动注入记忆、向量嵌入和学习后的自动续跑。

## 使用与验证

- [使用指南](docs/usage.md)涵盖模型选择、记忆、会话树、队列、旁问、审批和子任务卡片。
- [测试指南](docs/testing.md)列出隔离测试、真实模型验证和六个上游问题的回归范围。
- 运行 `npm test` 做本地回归。`--check` 验证启动、模型目录和 RPC 约定。空配置档首次使用可能尚无扩展启动记录。

这是独立维护的源码安装。`update --self` 只显示说明。更新源码后重新安装锁定依赖并构建，已打开的会话可在下一次启动时加载新代码。桥接诊断仅保存在本机。

## 来源与许可

基于 hash 的 [hashangit/omp-t3 v1.8.0](https://github.com/hashangit/omp-t3/tree/v1.8.0) 修改，沿用上游包声明的 [MIT 许可](LICENSE)。这里保留了 Pi 兼容版本号供 T3 识别。OMP 的实际版本由 `omp --version` 查询。
