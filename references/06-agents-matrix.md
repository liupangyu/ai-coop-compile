# 06 各软件能力与连接方式表（通用版）

> 这张表是**通用**的：写的是这些软件一般情况下能怎么接。你自己电脑上的实际情况，跑 `ac scan --detect` 看（装没装、开没开、调试口通不通、命令行在不在）。
> 「实测」一栏指本 skill 作者在一台 Windows 11 电脑上真跑过的；没写实测的都是**没测**。

| 软件 | 内核 | 能读写本机文件 | 能跑命令（当主调度） | 默认路线 | 命令行备用 | 实测 |
|---|---|---|---|---|---|---|
| DSH（DeepSeek Harness） | Electron | 能 | 能 | window | `dsh.cmd --profile headless`（有） | 命令行：执行/审查都跑通过；窗口路线没测（它常被用户自己占着） |
| WorkBuddy（腾讯） | Electron | 能（要开权限） | 能（要开「完全访问」，见下） | window（粘贴） | `codebuddy-lite-wb.mjs`（有） | **窗口粘贴发送 → 写文件交卷：通过**；命令行：通过 |
| 豆包电脑版 | Electron | 聊天模式不能；「新工作任务+本地电脑」据教程能（未核实） | 未核实 | window（调试口） | 无 | **调试口发送 + 收回复 + 当审查员：通过** |
| 反重力 Antigravity | Electron（VS Code 系） | 能 | 能（agent 有终端） | window（粘贴） | 安装目录里没有 | 没测 |
| TRAE CN | Electron（VS Code 系） | 能 | 能 | window（粘贴） | `trae-cn.cmd` 只开窗口，无头聊天没有 | 没测 |
| ZCode（智谱） | Electron | 能 | 能 | window（粘贴） | `zcode.cjs -p --cwd`（有，没实测，需它自己的登录） | 没测 |
| CodeArts（华为） | Electron（VS Code 系） | 能 | 能 | window（粘贴） | `agent-kernel.exe` HTTP 服务（没实测） | 没测 |
| Gemini 桌面版 | Electron | 不能 | 不能 | window（粘贴，只能人工看回复） | 无 | 没测 |
| Loomy | Electron | 未核实 | 未核实 | window（粘贴） | 无 | 没测 |
| ima.copilot | Chromium | 未核实 | 未核实 | window（粘贴） | 无 | 没测 |

## 怎么读这张表

- **能读写本机文件** → 用文件模式任务单，成品自己写进发件箱，粘贴路线就够用。
- **不能读写** → 用回复模式。回复要靠调试口才能收回来；没开调试口，只能截图看，适合人工转交。所以 Gemini / Loomy / ima 这类最好开调试口（要重启，问用户）。
- **当主调度**：必须能跑 `node ac.mjs`。DSH、WorkBuddy、IDE 类可以；豆包未核实；Gemini/Loomy/ima 不行。

## WorkBuddy 当执行员/主调度要开的权限

WorkBuddy 桌面版输入框下方有权限档位（实机 5.11.x 看到的是「允许完全访问」，带红色感叹号）。
- 开着「完全访问」：能读写任意文件、在本机终端跑命令，不再一条条问 → 当执行员、主调度都行。
- 没开：每次写文件/跑命令会弹确认，要用户点；主调度跑 ac 时会卡在确认上。
- 安装包自带的命令行（`codebuddy-lite-wb.mjs`）是**另一套**配置（`--tools` 参数决定能用哪些工具），和桌面版权限不相干，别混。

## 豆包能不能当主调度

公开教程（macOS 版）说「新工作任务 → 运行位置：本地电脑」后，Agent 能读改文件、在后台终端跑命令；权限三档（始终询问/按需确认/全部允许）。**Windows 版没核实**，手机发消息能不能触发电脑上的本地任务也**没核实**。在你电脑上确认的办法：在豆包「新工作任务（本地电脑）」里发「运行 node --version 并告诉我输出」，能回出版本号就能当主调度。

## 加一个新软件

见 [10-config-and-scan.md](10-config-and-scan.md) 第 4 节。
