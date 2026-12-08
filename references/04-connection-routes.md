# 04 连接口原理：怎么把汉字打进别的软件并发出去

主调度要能「往别的 AI 软件的输入框里打出汉字并发送」，再「知道它做完了没」。ac 有三条路，**默认走可见窗口**（用户要看得见它们在动）。

| 路线 | route 值 | 用户看得见吗 | 要重启软件吗 | 能收回复吗 | 稳不稳 |
|---|---|---|---|---|---|
| 调试口（CDP）打字 | `cdp`（window 自动选） | 看得见，字打进窗口 | 第一次开口要带参数重启 | 能（读页面） | 最稳 |
| 桌面粘贴 + 回车 | `paste`（window 自动选） | 看得见 | 不用 | 不能（只能截图看） | 看窗口布局 |
| 命令行无头 | `cli`（显式指定） | **看不见** | 不用 | 能（读输出） | 稳，但用户看不到 |
| 人工转交 | `manual` | — | — | — | ac 生成说明让用户自己粘 |

`route: "window"`（默认）= 先试调试口，通就 CDP；不通就桌面粘贴；连 exe 都没配就 manual。

---

## 1. 调试口（CDP）路线

### 原理
DSH、WorkBuddy、豆包、反重力、TRAE、ZCode、CodeArts、Gemini、Loomy、ima 这些桌面 AI 几乎都是 **Electron / Chromium** 做的。Chromium 带 `--remote-debugging-port=<端口>` 启动后，会在 `127.0.0.1:<端口>` 开一个 Chrome DevTools Protocol 接口：
- `GET http://127.0.0.1:<端口>/json/list` 列出所有页面（每个窗口/标签一个），带 `webSocketDebuggerUrl`。
- 连上那个 WebSocket，就能对页面发命令：`Runtime.evaluate`（在页面里跑 JS，读 DOM）、`Input.insertText`（像输入法上屏一样插入文字）、`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`（真实鼠标/键盘事件）。

只监听 127.0.0.1，外网连不上；但本机任何程序都能连，所以**只在需要时开**。

### 为什么用 `Input.insertText` 打汉字
- 富文本输入框（tiptap / ProseMirror / Slate / contenteditable）不认 JS 直接改 `innerText`，改了也发不出去（框架的状态没更新）。
- 模拟按键（keyDown 一个个字符）打不出汉字（汉字要输入法）。
- 系统剪贴板 / WM_CHAR 发到 Chromium 富文本框经常无效（有人实测过：豆包里键盘、WM_CHAR、剪贴板都无效，只有 `Input.insertText` 行）。
- `Input.insertText` 走的是和输入法上屏同一条路，框架会正常收到 input 事件。

### ac 的发送步骤（`cdpSend`）
1. **选页面**：`/json/list` 里按配置 `cdp.urlMatch` 挑（比如豆包挑 URL 含 `doubao-chat/chat` 的），没有就挑第一个有输入框的 page。
2. **probe（只读）**：找输入框（配置 `cdp.input` 选择器，没配就找页面上可见的 `[contenteditable=true]` / `textarea`）；读里面已有多少字；判断是不是「正在回复」（配置 `cdp.busy` 选择器可见，或页面末尾出现「正在生成 / 正在思考 / 停止生成」）。
3. **拦截**：输入框里**已经有字**（用户没发的草稿）或**正在回复** → 返回 blocked，什么都不动。`--force` 才跳过（别随便用）。
4. **新对话**（可选，配置 `cdp.newChat` 有就点；`--no-new-chat` 关掉）：每个任务一个干净对话，回复好认。
5. **真点一下输入框**：`Input.dispatchMouseEvent` 按下/抬起在输入框中心（富文本框只认真实点击后的焦点）。
6. **insertText** 整段文字（多行也行，insertText 里的换行不会触发发送）。
7. **核对**：读输入框，去掉空白后和原文比；不一致就清掉打了一半的内容，报错。
8. **发送**：优先点配置的 `cdp.sendButton`；没配就按位置找「和输入框同一行、靠右、近似正方形」的按钮点（批量驱动豆包连续出图时验证过的定位法）；都没有就按回车。
9. **核对清空**：等 1.5 秒读输入框，空了才算发出去。没清空 → 报「可能没发出去」。
10. 记下发送前回复条数和页面已有图片（baseline），给等回复用。

### 等回复结束（`cdpCollect`）——接力的关键
发一条 → 等它真的回完 → 读结果 → 再发下一条。判断「回完了」要同时满足：
- 回复条数 > 发送前的条数（新回复出现了）；
- 不在忙（停止按钮不可见、页面末尾没有「正在生成」类字样）；
- 最后一条回复的文字**连续 3 轮（每轮 4 秒）不变**；或者出现了结束标记 `<编号>-DONE`（去空白比较）。
- 要拉图（`order --images`）时，还要等新出现的大图数量连续两轮不变，再在页面里 `fetch` 图片地址转 base64 存盘，按文件头判断 png/jpg/webp/gif。

超时（默认 900 秒，`--timeout` 改）就返回「等回复超时」，任务保持 dispatched，可以 `ac shot <AI>` 看窗口。

### 豆包的选择器（来自开源项目 wjingshan/dsh-doubao-bridge，MIT）
| 用途 | 选择器 |
|---|---|
| 输入框 | `div.tiptap[contenteditable="true"]` |
| 发送按钮 | `[data-testid="chat_input_send_button"]` |
| 停止按钮（忙） | `[data-testid="chat_input_stop_button"]` |
| 助手消息 | `[data-testid="message_content"]` |
| 新对话 | 侧栏文字「新对话」 |

豆包改版后可能失效：`ac probe doubao` 看「输入框：找到/没找到」。没找到就 F12 不了（Electron 没开发者工具），可以连调试口用 `Runtime.evaluate` 查 DOM 更新选择器。

### 开调试口
见 [13-enable-debug-port.md](13-enable-debug-port.md)。要点：参数只在**启动时**生效，软件开着就得关掉重开；重开会丢掉当前没发的输入，所以 ac 重启前会先检查。

---

## 2. 桌面粘贴路线（没开调试口的软件）

### 原理
在**用户的桌面会话**里（不是后台服务会话）：把窗口切到前台 → 点一下输入框 → 剪贴板放入任务文字 → Ctrl+V → 回车 → 截图 → 还原剪贴板、前台窗口、鼠标位置。

### 为什么必须在桌面会话里跑
Windows 的远程登录（SSH）、服务、计划任务默认跑在 **Session 0**（看不见的后台会话），那里没有用户的窗口、剪贴板也不是用户的。在 Session 0 里起 GUI 程序，用户看不见，而且像 Edge 这类单实例程序会被后台那份「占住」，用户再双击就打不开。
所以 ac 在 Windows 上检测到自己在 Session 0 时，会建一个**一次性计划任务**（`schtasks /create /it /rl HIGHEST`，`/it` = 只在用户登录的交互会话里跑），在用户桌面上执行粘贴脚本，结果写回文件再删任务。

### 步骤（`pasteSend`）
1. 找到这个软件的主窗口（按进程名，配置 `process` / `detect.exeNames`）。没开 → 报错（可以先 `ac open <AI>`）。
2. 最小化的先还原；切到前台（Alt 键技巧绕过 Windows 的前台锁）；切不过去就报错。
3. `paste.preClicks`：先点这些位置（窗口内比例坐标），比如先点「新建任务」开一个新对话，让输入框在固定位置。
4. `paste.clickAt`：点输入框（比例坐标）。没配就直接粘到当前焦点。
5. **草稿检查**：用 Windows UI 自动化读焦点元素的值。**只信 Edit 控件的值**——Electron 富文本框的焦点常落在整页 Document/Custom 上，它会把整页文字读出来，误判成草稿（WorkBuddy 实测误报过 1086 字；Gemini 桌面版把输入框占位符「问问 Gemini」当成 9 字草稿）。**主调度先看 `ac shot <AI>` 截图确认输入框确实是空的**，再决定是否加 `--force` 跳过检查照发。真读到有字 → blocked 不动。
6. 存剪贴板原内容 → 放入任务文字 → Ctrl+V → 回车（`--no-enter` 不按）。
7. 截整屏存到 `日志\发送截图-<AI>-<时间>.jpg`，**主调度要看这张图确认字打进去了、发出去了**。
8. 还原剪贴板、前台窗口、鼠标位置。

### 坐标怎么定
`ac shot <AI>` 截窗口 → 看输入框在窗口里的大概位置 → 换算成比例（x/宽, y/高）写进 agents.local.json 的 `paste.clickAt`。窗口布局会随「新对话页 / 对话中」变化（WorkBuddy 新建任务页输入框在中上部，对话中在底部），所以最好配 `preClicks` 先点「新建任务」回到固定布局。

### 局限
- 会抢一下焦点（约 3–5 秒），用户正在打字会被打断——用户同意过才用。
- 收不到回复文字，只能靠 ① 执行员写文件（`_status.json`）② 截图。所以粘贴路线只适合**能写文件的 AI**；不能写文件又没调试口的，只能人工看。

---

## 3. 命令行无头（备用，显式 `--route cli`）

有的软件安装包里自带命令行，能不开窗口直接跑一轮 agent：
- **DSH**：`<安装目录>\resources\runtime\cli\bin\dsh.cmd --profile headless --json "<一行提示>"`，工作目录 = 当前文件夹。
- **WorkBuddy**：`node <安装目录>\resources\app.asar.unpacked\cli\dist\codebuddy-lite-wb.mjs -p -y --max-turns 20 --tools "Write,Read,Edit,Glob,Grep" "<一行提示>"`；默认模型要登录，或用 `CODEBUDDY_CONFIG_DIR` + `--model custom-local:<名>` 走自己的模型网关。
- **ZCode**：`zcode.cjs -p --cwd <目录> --mode build "<提示>"`（只看过 --help，没实测）。
- **CodeArts**：`agent-kernel.exe` 是 HTTP 服务（`--working-directory`、`--port`），不是一次性命令（没实测）。
- **TRAE CN**：`trae-cn.cmd` 只能打开文件夹/窗口，**没有无头聊天**。
- **反重力**：安装目录里没有命令行（另装的 CLI 没测）。

ac 只给命令行传**一行**「去读任务单文件」（批处理会截断多行和英文双引号；ac 还会拒绝含 `& | < > ^ % "` 的提示词，防止注入）。

**用户看不见命令行在干什么。** 用户要「看得见」，就别默认走这条。

---

## 4. 接力（连续发、等完、再发）

照「让豆包一镜一镜出图」的做法：
```
for 每一镜:
    在输入框打字（insertText） → 点发送
    等：这一镜的回复出现 + 不在生成 + 连续几轮不变
    读结果（文字/拉图）存盘
    隔 2 秒，下一镜
```
ac 里就是：每一镜一个任务（`order ... --images`），`ac run <项目>` 按编号顺序跑完 派活→等→审查→交付。也可以只要执行不要审查：用 `send` + 自己的循环，或者把审查员设成主调度自己（`--reviewer` 指另一个 AI）。

---

## 5. 结果回收：只信文件
- 能写文件：等 `发件箱\<编号>\_status.json` 出现（`wait` 每 5 秒看一次）。
- 回复模式：ac 收回回复写成 `成品.md` + 代写 `_status.json`（`collectedBy: "ac"`）。
- 审查：等 `审查\<编号>\_review.json`；回复模式同理。
- **绝不**凭截图里「看起来做完了」就判完成。
