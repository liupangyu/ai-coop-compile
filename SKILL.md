---
name: ai-coop-compile
description: 「AI共同编译」——让一个能在本机跑命令的主调度 AI，把一个项目拆成任务，发进电脑上其他 AI 软件（DSH、WorkBuddy、豆包、反重力 Antigravity、TRAE CN、ZCode、CodeArts、Gemini、Loomy、ima 等）开着的窗口聊天框里，让它们在用户看得见的窗口里干活，做完再交给另一个 AI 交叉审查，没通过带意见打回，通过才把成品交付给用户。带零依赖 Node 脚本 ac.mjs：建工作区、探测软件、调试口(CDP)打汉字发送、剪贴板粘贴发送、等回复、接力跑完整流程、自测。用在用户说「让几个 AI 一起做」「你当转达员派给别的 AI」「AI 控制 AI」「共同编译」「交叉审查」的时候。
---

# AI共同编译

一句话：**主调度 AI 当转达员**——把活发进别的 AI 软件的聊天框（用户在屏幕上能看到汉字打进去、AI 在窗口里干活），等它交卷，换一个 AI 审查，没过就打回重做，过了把成品交到用户手里。

这个 skill 是给**主调度**用的。执行和审查的 AI **什么都不装**。

---

## 0. 先读这四条铁律（违反任何一条都会出事）

1. **skill 只装在主调度这一个 AI 里。** 别的 AI 不装 skill、不一定读得到 AGENTS.md。所以**每一张任务单/审查单都必须自带全部规矩**：只做这一件事、成品写到哪个文件夹、完成状态文件怎么写、哪些事不许干、结束时回复什么。`ac order` 生成的任务单已经自带，**不许删减**。AGENTS.md 只是额外保险。详见 [references/02-order-format.md](references/02-order-format.md)。
2. **主调度必须是能在本机跑命令的 AI。** 它要跑 `node ac.mjs ...`。能跑命令的：DSH、WorkBuddy（桌面版能开终端）、TRAE/CodeArts/ZCode/反重力这类编程 IDE 的 agent、以及能远程登录这台电脑执行命令的 AI。**豆包电脑版能不能跑本机命令：公开教程说「新工作任务 → 运行位置选本地电脑」后能在后台终端跑命令，但本 skill 作者没在 Windows 上实测过，算「未核实」。** 纯聊天的（Gemini 网页壳、ima、Loomy）当不了主调度。见 [references/07-dispatcher-prompts.md](references/07-dispatcher-prompts.md)。
3. **默认发进看得见的窗口。** 用户要「看得见它们在动」。所以默认路线是 `window`：软件开了调试口就走 CDP 往窗口输入框打字发送；没开就在用户桌面上剪贴板粘贴 + 回车。后台命令行无头（`--route cli`）只作备用，用户看不见，**要显式指定才用**。见 [references/04-connection-routes.md](references/04-connection-routes.md)。
4. **结果一律靠文件回收，不靠「看聊天界面猜」。** 能写文件的 AI：成品写进它自己的 `发件箱\<任务编号>\`，最后写 `_status.json`。不能写文件的（豆包聊天模式等）：在回复里交成品，最后单独一行 `<任务编号>-DONE`，由 ac 从窗口里把回复（和图片）收回来写进发件箱。

---

## 1. 目录（`ac init` 建出来的）

```
AI共同编译\                 ← 根目录（默认 %USERPROFILE%\AI共同编译，可用 --root 或配置 root 改）
  00 总调度\
    ai-coop-compile\        ← 本 skill（SKILL.md / references / scripts / assets）
    agents.local.json       ← 你这台电脑的私人配置（scan --detect --save 生成，别公开）
    项目\<项目>\            ← PLAN.md、tasks.json、交付\
    任务板.md  日志\  启动脚本\  ac.cmd  README.md
  01 DSH\  02 WorkBuddy\  03 豆包\  04 反重力\  05 TRAE CN\  06 ZCode\  07 CodeArts\  08 Gemini\  09 Loomy\  10 ima\
    收件箱\  发件箱\  审查\  AGENTS.md
```

每个文件夹放什么、谁能写什么：[references/01-workspace-layout.md](references/01-workspace-layout.md)。

---

## 2. 第一次用：五步

| 步 | 谁做 | 做什么 |
|---|---|---|
| 1 | 主调度 | `node ac.mjs init` 建目录（只新建，已有的不动） |
| 2 | 主调度 | `node ac.mjs scan --detect --save` 找到每个软件装在哪、开没开、调试口通不通，写进 agents.local.json |
| 3 | **用户** | 在每个 AI 软件里把「工作目录 / 工作空间 / 项目文件夹」选成它自己那个文件夹（如 WorkBuddy 选 `02 WorkBuddy`）。逐个软件的步骤：[references/03-set-workdir.md](references/03-set-workdir.md)（查不到确切按钮的写了「未核实」） |
| 4 | 主调度 | `node ac.mjs probe <AI>`（调试口软件，只读看输入框）/ `node ac.mjs shot <AI>`（截窗口）确认能连 |
| 5 | 主调度 | 想让某个软件走调试口（更稳、能收回复）：`node ac.mjs enable <AI>` 生成带调试口的启动脚本。**重启软件前要问用户**（会关掉它正在开的对话）；用户同意后 `enable <AI> --restart`，脚本会先检查窗口输入框没草稿再重启 |

---

## 3. 一个项目怎么跑（主线）

```bat
node ac.mjs new 写周报 --goal "把本周工作整理成一份周报"
node ac.mjs order 写周报 --to workbuddy --reviewer doubao --title "初稿" --do "根据材料写周报初稿，800字内" --accept "有标题|分三段：完成/问题/下周|不超过800字" --inputs "D:\材料\本周.md"
node ac.mjs run 写周报
```

`run` 会自动接力：**派活 → 等交卷 → 交给审查员 → 等审查结果 → pass 就交付 / fail 带意见打回重做（最多 3 次）**，一个任务接一个任务，全程发在各软件的窗口里。卡住（没发出去、超时、对方说 blocked、次数用完）就停下报告，不硬闯。

也可以一步一步来：`dispatch` → `wait` → `review --by` → `wait --review` → `deliver` / `redo`。完整流程和每一步的状态：[references/05-workflow.md](references/05-workflow.md)。完整示例：[references/11-example-project.md](references/11-example-project.md)。

**像「让豆包连续出图」那样的接力**（发一条 → 等它回复/生成完 → 读结果 → 发下一条）：每条是一个任务，`run` 按顺序跑；`order --images` 会在回复结束后把窗口里新出现的大图拉回发件箱。等「生成完」的判断：新回复出现 + 不再显示「正在生成」类字样/停止按钮 + 连续几轮内容不变。见 [references/04-connection-routes.md](references/04-connection-routes.md) 第 4 节。

---

## 4. 主调度怎么当好转达员

- 先跟用户把项目说清楚（目标、成品是什么、交到哪），**写进 PLAN.md 再拆任务**。
- 每个任务只交给一个 AI 做；**审查员不能是作者本人**（ac 会拦）。
- 派给谁：能写文件、能跑命令的（DSH、WorkBuddy、IDE 类）做写代码/改文件；豆包适合文案、出图、搜资料；审查找另一家公司的模型，交叉看得更准。
- 打回时把审查意见原样带上（`redo` 自动做）；同一个任务第 3 次还不过，停下问用户。
- **不替用户拍板**：要花钱的、要登录的、要重启软件的、要删东西的，先问。
- 交付时告诉用户成品在哪个文件夹、谁做的、谁审的、审了几轮。

可直接复制的主调度提示词（通用版 / 豆包版 / WorkBuddy 版）：[references/07-dispatcher-prompts.md](references/07-dispatcher-prompts.md)。

---

## 5. 命令速查

```
init                         建目录（只新建）
scan [--detect] [--save]     装没装 / 开没开 / 调试口 / 命令行 / 建议路线
ports                        本机所有带调试口启动的程序
probe <AI>                   只读：输入框里有没有字、是不是正在回复（调试口）
open <AI>                    在用户桌面打开窗口（开着就切前台；不重启）
shot <AI>                    截这个软件的窗口
send <AI> --text/--file      直接发一段话（默认 window 路线）
new / order / dispatch / wait / review / redo / deliver / status / run
enable <AI> [--restart]      生成带调试口的启动脚本；--restart 先查草稿再重启
selftest [--chrome 浏览器]   自测（逻辑 + 可选无头浏览器 CDP 端到端）
```

参数细节和配置文件格式：[references/10-config-and-scan.md](references/10-config-and-scan.md)。

---

## 6. references 目录

| 文件 | 讲什么 |
|---|---|
| [01-workspace-layout.md](references/01-workspace-layout.md) | 目录结构、每个 AI 文件夹里放什么、AGENTS.md 规矩 |
| [02-order-format.md](references/02-order-format.md) | 任务单、审查单、状态文件、审查结果格式（为什么必须自带全部规矩） |
| [03-set-workdir.md](references/03-set-workdir.md) | 每个软件怎么把工作目录选成自己的文件夹（已核实/未核实分开写） |
| [04-connection-routes.md](references/04-connection-routes.md) | 连接口原理：窗口(CDP/粘贴)、命令行；草稿检查；等回复结束；拉图 |
| [05-workflow.md](references/05-workflow.md) | 派活→执行→交叉审查→打回→交付，状态机，run 接力 |
| [06-agents-matrix.md](references/06-agents-matrix.md) | 各软件能力和可用连接方式表（哪些实测过） |
| [07-dispatcher-prompts.md](references/07-dispatcher-prompts.md) | 主调度提示词：通用版、豆包版、WorkBuddy 版 |
| [08-phone-pc.md](references/08-phone-pc.md) | 手机发任务、电脑执行：哪些验证过、哪些没有 |
| [09-troubleshooting.md](references/09-troubleshooting.md) | 故障排查 |
| [10-config-and-scan.md](references/10-config-and-scan.md) | agents.json / agents.local.json 字段、scan 探测、加新软件 |
| [11-example-project.md](references/11-example-project.md) | 完整示例项目（从建项目到交付，每步的命令和文件） |
| [12-safety.md](references/12-safety.md) | 安全规矩（草稿、重启、凭证、删除、花钱） |
| [13-enable-debug-port.md](references/13-enable-debug-port.md) | 给 Electron 软件开调试口、自动重启的检查流程 |
| [14-selftest.md](references/14-selftest.md) | 自测项清单、怎么跑、交付前检查表 |

---

## 7. 交付前自检（主调度每次交付前过一遍）

- [ ] 成品在 `00 总调度\项目\<项目>\交付\<任务编号>\`，而且是 **pass** 过的那一版
- [ ] 审查员和作者不是同一个 AI
- [ ] 每条验收标准审查员都给了依据（`_review.json` 的 checks）
- [ ] 没有任何密码 / Key / 登录凭证出现在成品和日志里
- [ ] 中途没重启过用户没同意重启的软件；没删用户的文件
- [ ] 告诉用户：成品在哪、谁做谁审、审了几轮、哪里没核实
