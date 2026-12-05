# AI共同编译（ai-coop-compile）

让一个 AI 当「主调度」，把项目拆成任务，**发进你电脑上其他 AI 软件开着的聊天窗口里**（你在屏幕上能看到汉字打进去、它们在窗口里干活），做完交给另一个 AI 交叉审查，不过就带着意见打回，过了才把成品交给你。

支持（可自己加）：DSH、WorkBuddy、豆包、Google Antigravity（反重力）、TRAE CN、ZCode、CodeArts、Gemini、Loomy、ima。

- 只装在主调度那一个 AI 里；执行和审查的 AI 什么都不用装——每张任务单自带全部规矩。
- 主调度要能在本机跑命令（`node`）。
- 连接方式：调试口（CDP，`Input.insertText` 打汉字，能查草稿、收回复、拉图）→ 桌面剪贴板粘贴+回车 → 命令行无头（备用）。
- 结果全靠文件回收：成品进发件箱 + `_status.json`，审查写 `_review.json`。
- 零依赖：一个 `scripts/ac.mjs`，Node ≥ 22，Windows 10/11。

## 快速开始

```bat
node scripts\ac.mjs init                  建 %USERPROFILE%\AI共同编译\ 和每个 AI 的文件夹
node scripts\ac.mjs scan --detect --save  找到各软件装在哪、开没开、调试口通不通
node scripts\ac.mjs new 联调测试 --goal "测试"
node scripts\ac.mjs order 联调测试 --to workbuddy --reviewer doubao --title hello --do "在你的发件箱任务文件夹里写 hello.txt，内容 hello" --accept "有 hello.txt|内容是 hello|有 _status.json"
node scripts\ac.mjs run 联调测试
```

然后在每个 AI 软件里把工作目录选成它自己的文件夹（`references/03-set-workdir.md`）。

完整说明：[SKILL.md](SKILL.md)。自测：`node scripts\ac.mjs selftest [--chrome <浏览器路径>]`。

## 目录

```
SKILL.md                给主调度 AI 读的说明书
references/             14 份细节文档（目录、任务单格式、各软件设工作目录、连接口原理、流程、提示词、故障排查、安全…）
scripts/ac.mjs          全部功能
assets/agents.json      通用默认配置（你自己的路径会写进 <根目录>\00 总调度\agents.local.json，别公开它）
```

## 安全

不会重启软件，除非你加 `--restart`（而且会先检查输入框没草稿）；输入框里有你没发的字、对方正在回复时一律不发；不读任何软件的登录凭证。详见 `references/12-safety.md`。

## 致谢

豆包页面选择器参考了 [wjingshan/dsh-doubao-bridge](https://github.com/wjingshan/dsh-doubao-bridge)（MIT）。

## 许可

MIT © liupangyu
