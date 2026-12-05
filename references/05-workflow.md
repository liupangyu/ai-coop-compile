# 05 流程：派活 → 执行 → 交叉审查 → 打回 → 交付

## 1. 状态机

```
ordered ──dispatch──▶ dispatched ──(执行员写 _status.json)──▶ done ──review──▶ reviewing ──(审查员写 _review.json)──▶ pass ──deliver──▶ delivered
   ▲                       │                                    │                                                   │
   │                       └──(status=blocked)──▶ blocked       └─────────────────────────────────────▶ fail ──redo──┘（回到 ordered，第 n+1 次）
```

| 状态 | 意思 | 下一步 |
|---|---|---|
| ordered | 任务单已写进执行员收件箱 | `dispatch` |
| dispatched | 已发进执行员窗口 | `wait` |
| done | 执行员交卷了（_status.json status=done） | `review --by <另一个AI>` |
| blocked | 执行员说做不了 | 主调度看 note，改任务单或问用户 |
| reviewing | 审查单已发给审查员 | `wait --review` |
| pass | 审查通过 | `deliver` |
| fail | 审查没过 | `redo`（≤ maxAttempts 次，默认 3） |
| delivered | 成品已拷到 项目\<项目>\交付\<编号>\ | 告诉用户 |

所有状态和每一步的历史都在 `项目\<项目>\tasks.json`，`任务板.md` 自动刷新。

## 2. 每一步 ac 做了什么

**new**：建 `项目\<项目>\`、PLAN.md 模板、tasks.json。

**order**：生成编号 `<项目>-T<n>`；把 `--inputs` 的材料拷进执行员 `收件箱\<编号>-材料\`；写任务单 `收件箱\<编号>.md`（文件模式或回复模式，看执行员 `canWriteFiles`）。`--reviewer` 预先指定审查员（不能是执行员本人）。

**dispatch**：已经 done/pass/delivered 的拒绝重复派。按路线发：
- 能读文件：发一行「请先完整读取这个文件…<任务单路径>」；
- 回复模式：发任务单全文。
记下 baseline（回复条数、已有图片），状态 → dispatched。没发出去（草稿拦截、窗口没开）状态不变，history 里写原因。

**wait**：每 5 秒看一次执行员发件箱的 `_status.json`；回复模式同时从窗口收回复（见 04 第 1 节）。到了 → done/blocked；超时 → 不变。

**review --by X**：X 不能是作者。把作者 `发件箱\<编号>\` 整个拷到 X 的 `审查\<编号>\待审\`，写审查单，发给 X。状态 → reviewing。

**wait --review**：等 X 的 `审查\<编号>\_review.json`；回复模式从窗口收 JSON。verdict=pass → pass；fail → fail，把 ok=false 的条目存为 feedback。

**redo**：次数 < maxAttempts 才行。旧成品改名 `发件箱\<编号>-第n次\` 留档；attempt+1；重写任务单（带「上一次没通过，审查意见」）；状态 → ordered。下一轮审查默认换人（避免同一个审查员一直卡）。

**deliver**：只认 pass。把作者发件箱里的成品拷到 `项目\<项目>\交付\<编号>\`。

## 3. run：一条命令接力到底

```bat
node ac.mjs run <项目> [--task <编号>] [--reviewer <AI>] [--once] [--max-steps 60]
```

循环：找第一个没交付的任务 → 按它的状态做下一步 → 再找……

- 审查员：`--reviewer` > 任务自带的 reviewer > 配置里 roles 含 reviewer、不是作者、有连接口的第一个 AI。
- **会停下来的情况**（停下就报告，等主调度/用户处理）：没发出去；等交卷超时；等审查超时或看不懂；执行员 blocked；同一个任务打回次数用完；出错。
- `--once` 只走一步（适合主调度每一步都要看一眼的时候）。

实测（2026-12-05，Windows 11 真机）：WorkBuddy（窗口粘贴）执行 → 豆包（调试口）审查 → 交付，`run` 一条命令 68 秒跑完。

## 4. 交叉审查的规矩

1. **作者不能审自己**（ac 在 order 和 review 两处都拦）。
2. 尽量**换一家公司的模型**审：同一家模型容易犯同样的错、也容易放过同样的错。
3. 审查员只读副本，只写 `_review.json`；每条验收标准都要给依据（`why`）。
4. 审查员说 fail，主调度**不替执行员辩护**，原样打回；觉得审查员审错了，换一个审查员再审（`review --by 别人`），别直接改成 pass。
5. 第 3 次还不过 → 停，告诉用户：哪条一直不过、两边各怎么说，让用户拍板。

## 5. 并行

`run` 是串行的（一个任务接一个）。要并行：给不同 AI 各开一个项目，或者手动对多个任务 `dispatch`，再分别 `wait`。同一个 AI 同时只派一个任务（它的窗口一次只能干一件事）。

## 6. 主调度在每一步该跟用户说什么

- 派出去时：「已发给 WorkBuddy（窗口里能看到），做的是 XX」。
- 交卷时：「WorkBuddy 交了 2 个文件，交给豆包审查」。
- 打回时：「豆包说第 2 条不过：……，已打回让 WorkBuddy 重做（第 2 次）」。
- 交付时：「通过了，成品在 …\交付\<编号>\，WorkBuddy 做、豆包审，审了 1 轮」。
- 停下时：说清卡在哪一步、为什么、要用户做什么。**不要说「已完成」除非状态是 delivered。**
