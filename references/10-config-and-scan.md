# 10 配置文件与 scan 探测

## 1. 两层配置

| 文件 | 放哪 | 内容 | 公开？ |
|---|---|---|---|
| `assets/agents.json` | skill 里 | 通用默认：每个软件的名字、文件夹、能力、怎么探测、调试口端口、选择器 | 可以公开 |
| `agents.local.json` | `<根目录>\00 总调度\`（或 skill 目录 / skill 上一级） | **你这台电脑**的：真实安装路径、命令行环境变量、实际调试口端口、粘贴坐标、启用/停用 | **不要公开** |

加载顺序：`agents.json` → 叠加 `agents.local.json`（按 `key` 合并，local 里写了的字段覆盖默认，没写的保留默认；local 里有新 key 就是新软件）。`--config` / `--local` 可以指定别的文件。

## 2. 顶层字段

```json
{
  "root": "%USERPROFILE%\\AI共同编译",
  "dispatcherDir": "00 总调度",
  "node": "node",
  "self": null,
  "doNotRestart": [],
  "defaults": { "timeoutSec": 900, "maxAttempts": 3 },
  "agents": [ … ]
}
```

| 字段 | 说明 |
|---|---|
| root | 总工作区。支持 `%环境变量%`。命令行 `--root` 优先 |
| node | 跑命令行备用路线时用的 node（WorkBuddy CLI 要 Node ≥ 22） |
| self | 主调度自己是哪个 key（如 `"workbuddy"`）。设了就不许往自己窗口发。也可用环境变量 `AC_SELF` |
| doNotRestart | 这些 key 的软件 `enable --restart` 一律拒绝（比如正被别的程序用着的） |
| defaults.timeoutSec | wait 默认超时（秒） |
| defaults.maxAttempts | 一个任务最多做几次（含第一次） |

## 3. 每个 agent 的字段

```json
{
  "key": "workbuddy",              // 唯一 id，命令里用它
  "name": "WorkBuddy",             // 显示名，写进任务单「你是…」
  "alias": ["腾讯WorkBuddy"],      // 命令里也能用别名
  "folder": "02 WorkBuddy",        // 在根目录下的文件夹名
  "enabled": true,                 // false = 不建文件夹、scan 标停用
  "exe": "D:\\…\\WorkBuddy.exe",   // 真实路径（local 里写；scan --detect --save 自动填）
  "exeArgs": "",                   // open 时带的参数
  "process": "WorkBuddy",          // 进程名（不带 .exe），找窗口用
  "canWriteFiles": true,           // true = 文件模式任务单；false = 回复模式
  "canRunCommands": true,          // 能不能当主调度
  "roles": ["worker","reviewer","dispatcher"],
  "route": "window",               // window(默认) | cdp | paste | cli | manual | ssh
  "detect": { "exeNames": [], "shortcutNames": [], "commonPaths": [] },
  "cli":  { "kind": "node|cmd|exe|http-server", "script": "", "cmd": "", "args": [], "env": {}, "tested": false, "note": "" },
  "cdp":  { "port": 9232, "urlMatch": "", "input": [], "sendButton": "", "busy": "", "busyText": [], "reply": "", "newChat": "", "geomSend": true, "stableRounds": 3, "minImg": 512 },
  "paste":{ "preClicks": [[0.12,0.14,1500]], "clickAt": [0.6,0.36] },
  "workdirSteps": "workbuddy"      // 对应 03-set-workdir.md 的小节
}
```

- `cli` 里的 `{installDir}` 会换成 exe 所在文件夹。`env` 里可以写 `%变量%`。
- `cdp.input` 是选择器数组，按顺序找第一个可见的；不写就找页面上可见的 contenteditable / textarea。
- `cdp.newChat` 是一段 JS 表达式，返回 true 表示点到了。
- `paste` 坐标是**窗口内比例**（0–1），preClicks 第三个数是点完等多少毫秒。

## 4. scan 和自动探测

```bat
node ac.mjs scan                 只看配置里写的
node ac.mjs scan --detect        另外自动找安装位置
node ac.mjs scan --detect --save 找到的写进 agents.local.json（只补 exe，不覆盖你写过的）
```

`--detect` 找的地方（按顺序，找到就停）：
1. **正在运行的进程**：按 `detect.exeNames` 找进程，取它的可执行文件路径（最准）。
2. **快捷方式**：当前用户桌面、公共桌面、用户和全局开始菜单「程序」里的 `.lnk`；先按目标 exe 文件名匹配 `detect.exeNames`，再按快捷方式名字匹配 `detect.shortcutNames`。

3. **常见目录**：`detect.commonPaths`（`%LOCALAPPDATA%\Programs\…`、`%ProgramFiles%\…`）。

scan 每行输出：装没装（从哪找到的）、在运行、调试口（几号通/不通/没开）、命令行（有/没有/路径不存在/未实测）、文件夹建没建、当前路线、建议路线。

## 5. 加一个新软件

在 agents.local.json 的 `agents` 里加一项（新 key）：

```json
{ "key": "kimi", "name": "Kimi", "folder": "11 Kimi", "enabled": true,
  "exe": "D:\\Apps\\Kimi\\Kimi.exe", "process": "Kimi",
  "canWriteFiles": false, "canRunCommands": false, "roles": ["worker"],
  "route": "window", "cdp": { "port": 9241 } }
```

然后：`ac init`（建 `11 Kimi` 文件夹）→ `ac scan` → `ac shot kimi` 看窗口、量 `paste.clickAt` → 发个 hello 测试（11 第 1 节）。

## 6. 例子：停用一个不确定用途的软件

```json
{ "key": "某软件", "enabled": false, "note": "不确定用途，先不用" }
```
