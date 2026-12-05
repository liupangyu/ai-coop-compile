#!/usr/bin/env node
// AI共同编译 · ac.mjs —— 主调度 AI 用来“给别的 AI 派活、收活、交叉审查、交付”的零依赖脚本。
// 需要 Node >= 22（用内置 fetch / WebSocket）。MIT License, (c) 2026 liupangyu。
// 用法：node ac.mjs help
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.0';
const IS_WIN = process.platform === 'win32';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');
const STATUS_FILE = '_status.json';
const REVIEW_FILE = '_review.json';
const SUB = { inbox: '收件箱', outbox: '发件箱', review: '审查' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

// ---------------------------------------------------------------- 参数
function parseArgs(argv) {
  const pos = []; const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { opt[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const k = a.slice(2); const nx = argv[i + 1];
      if (nx !== undefined && !nx.startsWith('--')) { opt[k] = nx; i++; } else opt[k] = true;
    } else pos.push(a);
  }
  return { pos, opt };
}
const textArg = (v) => (typeof v === 'string' && v.startsWith('@')) ? fs.readFileSync(v.slice(1), 'utf8') : (v === true ? '' : (v || ''));

// ---------------------------------------------------------------- 配置
function expandEnv(s) {
  if (typeof s !== 'string') return s;
  return s.replace(/%([A-Za-z0-9_()]+)%/g, (m, k) => {
    const v = process.env[k] ?? process.env[k.toUpperCase()] ?? (k.toUpperCase() === 'USERPROFILE' ? os.homedir() : undefined);
    return v === undefined ? m : v;
  });
}
function readJson(f, dflt) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { if (dflt !== undefined) return dflt; throw new Error(`读不了 JSON：${f}（${e.message}）`); }
}
function writeJson(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2) + '\n', 'utf8'); }
function deepMerge(a, b) {
  if (Array.isArray(b) || typeof b !== 'object' || b === null) return b;
  const o = { ...(a && typeof a === 'object' && !Array.isArray(a) ? a : {}) };
  for (const [k, v] of Object.entries(b)) o[k] = (k in o) ? deepMerge(o[k], v) : v;
  return o;
}
function mergeConfig(base, local) {
  if (!local) return base;
  const out = { ...base, ...Object.fromEntries(Object.entries(local).filter(([k]) => k !== 'agents')) };
  out.defaults = { ...(base.defaults || {}), ...(local.defaults || {}) };
  const list = (base.agents || []).map((a) => ({ ...a }));
  for (const la of (local.agents || [])) {
    const i = list.findIndex((a) => a.key === la.key);
    if (i >= 0) list[i] = deepMerge(list[i], la); else list.push(la);
  }
  out.agents = list;
  return out;
}
function loadConfig(opt = {}) {
  const baseFile = opt.config || process.env.AC_CONFIG || path.join(SKILL, 'assets', 'agents.json');
  let cfg = readJson(baseFile);
  const tried = [];
  const overlays = [opt.local, process.env.AC_LOCAL, path.join(SKILL, 'assets', 'agents.local.json'), path.join(SKILL, 'agents.local.json'), path.join(SKILL, '..', 'agents.local.json')].filter(Boolean);
  for (const f of overlays) { tried.push(f); if (fs.existsSync(f)) { cfg = mergeConfig(cfg, readJson(f)); cfg._localFiles = [...(cfg._localFiles || []), f]; } }
  if (opt.root || process.env.AC_ROOT) cfg.root = opt.root || process.env.AC_ROOT;
  cfg.root = path.resolve(expandEnv(cfg.root || path.join(os.homedir(), 'AI共同编译')));
  cfg.dispatcherDir = cfg.dispatcherDir || '00 总调度';
  const rootLocal = path.join(cfg.root, cfg.dispatcherDir, 'agents.local.json');
  if (fs.existsSync(rootLocal) && !(cfg._localFiles || []).includes(rootLocal)) {
    cfg = mergeConfig(cfg, readJson(rootLocal)); cfg._localFiles = [...(cfg._localFiles || []), rootLocal];
    if (opt.root || process.env.AC_ROOT) cfg.root = path.resolve(expandEnv(opt.root || process.env.AC_ROOT));
    else cfg.root = path.resolve(expandEnv(cfg.root));
  }
  cfg._baseFile = baseFile; cfg._rootLocal = rootLocal;
  cfg.defaults = { timeoutSec: 900, maxAttempts: 3, ...(cfg.defaults || {}) };
  cfg.node = expandEnv(cfg.node || 'node');
  for (const a of cfg.agents) normalizeAgent(a);
  return cfg;
}
function normalizeAgent(a) {
  a.exe = expandEnv(a.exe || null);
  const inst = a.exe ? path.dirname(a.exe) : null;
  const fill = (s) => (typeof s === 'string') ? expandEnv(s).replace(/\{installDir\}/g, inst || '{installDir}') : s;
  if (a.cli) { for (const k of ['cmd', 'script', 'exe']) if (a.cli[k]) a.cli[k] = fill(a.cli[k]); if (a.cli.env) for (const k of Object.keys(a.cli.env)) a.cli.env[k] = fill(a.cli.env[k]); }
  a.roles = a.roles || ['worker'];
  return a;
}
function getAgent(cfg, key) {
  const k = String(key || '').toLowerCase();
  const a = cfg.agents.find((x) => x.key.toLowerCase() === k || (x.name || '').toLowerCase() === k || (x.alias || []).some((y) => y.toLowerCase() === k));
  if (!a) throw new Error(`配置里没有这个 AI：${key}。可用：${cfg.agents.map((x) => x.key + '(' + x.name + ')').join(' ')}`);
  return a;
}

// ---------------------------------------------------------------- 路径
const P = {
  disp: (c) => path.join(c.root, c.dispatcherDir),
  agent: (c, a) => path.join(c.root, a.folder),
  inbox: (c, a) => path.join(c.root, a.folder, SUB.inbox),
  outbox: (c, a) => path.join(c.root, a.folder, SUB.outbox),
  review: (c, a) => path.join(c.root, a.folder, SUB.review),
  projects: (c) => path.join(c.root, c.dispatcherDir, '项目'),
  project: (c, p) => path.join(c.root, c.dispatcherDir, '项目', p),
  logs: (c) => path.join(c.root, c.dispatcherDir, '日志'),
  board: (c) => path.join(c.root, c.dispatcherDir, '任务板.md'),
};
function safeName(s) {
  const t = String(s || '').trim();
  if (!t || !/^[\p{L}\p{N}_\-]+$/u.test(t)) throw new Error(`项目名只能用中文/字母/数字/-/_，不能有空格和符号：「${s}」`);
  return t;
}
function projOf(id) { const m = /^(.+)-T(\d+)$/.exec(id || ''); if (!m) throw new Error(`任务编号格式应为 <项目>-T<数字>：${id}`); return m[1]; }
function logLine(cfg, msg) {
  try { fs.mkdirSync(P.logs(cfg), { recursive: true }); fs.appendFileSync(path.join(P.logs(cfg), `ac-${now().slice(0, 10)}.log`), `[${now()}] ${msg}\n`, 'utf8'); } catch {}
}
function mkdirp(d, created) { if (!fs.existsSync(d)) { fs.mkdirSync(d, { recursive: true }); created && created.push(d); } }
function writeIfAbsent(f, content, created) { if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content, 'utf8'); created && created.push(f); return true; } return false; }
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}
function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(f, base)); else out.push(path.relative(base, f));
  }
  return out;
}

// ---------------------------------------------------------------- 模板
function agentsMd(cfg, a) {
  return `# ${a.name} 的工作区规矩（AI共同编译）

这个文件夹是「${a.name}」在 AI共同编译 里的专属工作区。主调度会把任务单放进「${SUB.inbox}」。
**每张任务单都自带全部规矩，以任务单为准；这个文件只是额外保险。**

- ${SUB.inbox}\\：主调度放任务单（<任务编号>.md）和材料（<任务编号>-材料\\）。只读，别改别删。
- ${SUB.outbox}\\<任务编号>\\：你的成品全写这里，最后写 ${STATUS_FILE}：
  {"id":"<任务编号>","status":"done","by":"${a.key}","files":["成品文件名"],"note":"一句话"}
  做不了就把 status 写成 "blocked"，note 写原因。不许假装完成。
- ${SUB.review}\\<任务编号>\\：轮到你当审查员时，待审成品在「待审\\」里；你只写 ${REVIEW_FILE}，不改待审文件。

通用禁止：只做任务单里那一件事；不动本文件夹以外的文件；不派子任务/子智能体；不切换模型；
不联网下载安装东西；不删除文件；不读取、不输出任何密码、Key、登录凭证；不确定就写进 note，不要编。
`;
}
function rulesBlock(cfg, a, agentDir) {
  return `## 规矩（必须遵守，这张单子就是全部说明，不需要去找别的规矩文件）
1. 只做这一张任务单里的事，别的任务不碰，做完就停。
2. 只在你的工作区「${agentDir}」里读写；工作区以外的文件一律不动（材料只读）。
3. 不许自己派子任务或子智能体，不许切换模型，不许联网下载或安装任何东西，不许删除任何文件。
4. 不许读取、复制或在回复里输出任何密码、Key、Token、登录凭证。
5. 不确定、做不到的地方如实写出来，不要编，不要假装完成。`;
}
function orderText(cfg, a, t, proj) {
  const agentDir = P.agent(cfg, a);
  const out = path.join(P.outbox(cfg, a), t.id);
  const mats = (t.inputs || []).length ? (t.inputs.map((f) => `- ${path.join(P.inbox(cfg, a), t.id + '-材料', path.basename(f))}`).join('\n')) : '- （没有）';
  const accept = (t.accept || []).map((x, i) => `${i + 1}. ${x}`).join('\n') || '1. 成品符合「要做什么」的全部要求';
  const redo = t.feedback ? `\n## 上一次没通过，审查意见（这次必须逐条改掉）\n${t.feedback}\n` : '';
  const head = `# 任务单 ${t.id}${t.attempt > 1 ? `（第 ${t.attempt} 次）` : ''}

你是「${a.name}」，这一轮你是**执行员**。项目：${proj.project}（总目标：${proj.goal || '见下'}）。

## 要做什么
${t.title ? `**${t.title}**\n\n` : ''}${t.do || '(主调度没写具体内容——这种情况请直接写 blocked)'}

## 材料（只读）
${mats}
${redo}
## 验收标准（审查员会逐条检查）
${accept}
`;
  if (a.canWriteFiles) {
    return `${head}
## 交付方式（必须照做）
1. 新建文件夹「${out}」，全部成品写在里面，用中文或英文文件名都行。
2. 最后在同一个文件夹里写「${STATUS_FILE}」，内容只有一行 JSON：
   {"id":"${t.id}","status":"done","by":"${a.key}","files":["成品文件名1"],"note":"一句话说明"}
   做不了就写 {"id":"${t.id}","status":"blocked","by":"${a.key}","files":[],"note":"卡在哪里"}
3. 先写成品，最后写 ${STATUS_FILE}（主调度看到它就当你交卷了）。

${rulesBlock(cfg, a, agentDir)}

## 结束时只回复一行
${t.id} 完成   或   ${t.id} 卡住：原因
`;
  }
  return `${head}
## 交付方式（必须照做）
你不用写文件。直接在回复里输出**成品正文**（不要寒暄、不要解释过程）。
成品输出完后，最后单独一行写：${t.id}-DONE
做不到就只回复一行：${t.id}-BLOCKED：原因

## 规矩
1. 只做这一件事。2. 不编造事实，不确定的地方标「待核实」。3. 不输出任何密码、Key、登录凭证。
`;
}
function reviewText(cfg, r, t, proj, worker) {
  const dir = path.join(P.review(cfg, r), t.id);
  const pend = path.join(dir, '待审');
  const files = listFiles(pend).map((f) => `- ${path.join(pend, f)}`).join('\n') || '- （待审文件夹是空的——直接判 fail）';
  const accept = (t.accept || []).map((x, i) => `${i + 1}. ${x}`).join('\n') || '1. 成品符合任务要求';
  const head = `# 审查单 ${t.id}${t.attempt > 1 ? `（第 ${t.attempt} 次提交）` : ''}

你是「${r.name}」，这一轮你是**审查员，不是作者**（作者是「${worker.name}」）。项目：${proj.project}。

## 原任务
${t.title ? `**${t.title}**\n\n` : ''}${t.do || ''}

## 待审成品
${files}

## 验收标准（逐条检查，每条给出依据）
${accept}
`;
  if (r.canWriteFiles) {
    return `${head}
## 交付方式（必须照做）
不许修改、移动、删除待审文件。只在「${dir}」里写「${REVIEW_FILE}」，内容一行 JSON：
{"id":"${t.id}","verdict":"pass","by":"${r.key}","checks":[{"item":"标准1原文","ok":true,"why":"依据"}]}
有任何一条不满足就 "verdict":"fail"，并在对应 why 里写清楚哪里不对、该怎么改。

${rulesBlock(cfg, r, P.agent(cfg, r))}

## 结束时只回复一行
${t.id} pass   或   ${t.id} fail：最主要的问题
`;
  }
  return `${head}
（你读不到本机文件的话，下面附上了待审成品原文。）
${listFiles(pend).slice(0, 5).map((f) => { try { return `\n----- ${f} -----\n` + fs.readFileSync(path.join(pend, f), 'utf8').slice(0, 6000); } catch { return ''; } }).join('\n')}

## 交付方式
只回复一段 JSON（不要别的文字）：
{"id":"${t.id}","verdict":"pass 或 fail","by":"${r.key}","checks":[{"item":"标准原文","ok":true,"why":"依据"}]}
JSON 之后单独一行写：${t.id}-DONE
`;
}
function planTemplate(proj, goal) {
  return `# ${proj}

总目标：${goal || '（待填）'}
创建：${now()}

## 任务表
| 编号 | 做什么 | 执行 | 审查 | 状态 |
|------|--------|------|------|------|

（状态以 tasks.json 为准；这张表由主调度维护，ac status 会刷新 任务板.md。）
`;
}

// ---------------------------------------------------------------- 项目状态
function loadProj(cfg, proj) {
  const f = path.join(P.project(cfg, proj), 'tasks.json');
  if (!fs.existsSync(f)) throw new Error(`项目不存在：${proj}（先 ac new ${proj} --goal "..."）`);
  return readJson(f);
}
function saveProj(cfg, pj) { writeJson(path.join(P.project(cfg, pj.project), 'tasks.json'), pj); refreshBoard(cfg); }
function hist(t, s) { (t.history = t.history || []).push(`[${now()}] ${s}`); }
function refreshBoard(cfg) {
  const rows = [];
  const pd = P.projects(cfg);
  if (fs.existsSync(pd)) for (const p of fs.readdirSync(pd)) {
    const f = path.join(pd, p, 'tasks.json'); if (!fs.existsSync(f)) continue;
    const pj = readJson(f, null); if (!pj) continue;
    for (const t of Object.values(pj.tasks || {})) rows.push(`| ${t.id} | ${(t.title || '').replace(/\|/g, '/').slice(0, 30)} | ${t.to} | ${t.reviewer || '-'} | ${t.state} | ${t.attempt || 1} | ${(t.history || []).slice(-1)[0] || ''} |`);
  }
  const md = `# 任务板（ac 自动生成，别手改）\n\n更新：${now()}\n\n| 任务 | 内容 | 执行 | 审查 | 状态 | 第几次 | 最近一步 |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}\n\n状态：ordered 已写单 → dispatched 已派 → done 已交卷 / blocked 卡住 → reviewing 审查中 → pass / fail → delivered 已交付\n`;
  try { fs.mkdirSync(P.disp(cfg), { recursive: true }); fs.writeFileSync(P.board(cfg), md, 'utf8'); } catch {}
}
function readStatus(f) {
  if (!fs.existsSync(f)) return null;
  const raw = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').trim();
  try { return JSON.parse(raw); } catch {}
  const m = raw.match(/\{[\s\S]*\}/); if (m) { try { return JSON.parse(m[0]); } catch {} }
  return { status: 'invalid', note: `状态文件不是合法 JSON：${raw.slice(0, 200)}` };
}

// ---------------------------------------------------------------- Windows 辅助
function ps(script, timeout = 60000) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;${script}`], { encoding: 'utf8', timeout, maxBuffer: 1 << 26, windowsHide: true });
  if (r.error) throw r.error;
  return (r.stdout || '').trim();
}
let _sess;
function mySession() {
  if (!IS_WIN) return -1;
  if (_sess === undefined) { try { _sess = Number(ps(`(Get-Process -Id ${process.pid}).SessionId`)); } catch { _sess = -1; } }
  return _sess;
}
function winProcs() {
  if (!IS_WIN) return [];
  try {
    const j = ps(`Get-CimInstance Win32_Process | Select-Object ProcessId,Name,SessionId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`, 90000);
    const a = JSON.parse(j || '[]'); return Array.isArray(a) ? a : [a];
  } catch { return []; }
}
// 在用户桌面会话里跑一段 PowerShell（剪贴板、键盘、截图都要求桌面会话）。
// 如果当前就在桌面会话直接跑；如果在 Session 0（比如经 SSH 进来），用一次性计划任务 /it 跑，跑完删掉计划任务。
async function runInDesktop(cfg, psBody, timeoutSec = 60) {
  const dir = path.join(P.logs(cfg), 'gui'); fs.mkdirSync(dir, { recursive: true });
  const tag = 'ac' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const ps1 = path.join(dir, tag + '.ps1'); const res = path.join(dir, tag + '.json');
  const full = `$ErrorActionPreference='Stop'\n$__res='${res.replace(/'/g, "''")}'\n${psBody}\n`;
  fs.writeFileSync(ps1, '\uFEFF' + full, 'utf8');
  const s = mySession();
  if (s !== 0) {
    spawnSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', ps1], { timeout: timeoutSec * 1000, windowsHide: true });
  } else {
    const tn = 'AC_GUI_' + tag;
    const tr = `powershell -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File \\"${ps1}\\"`;
    let c = spawnSync('schtasks', ['/create', '/f', '/tn', tn, '/sc', 'once', '/st', '23:59', '/it', '/rl', 'HIGHEST', '/tr', `"${tr}"`], { encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true });
    if (c.status !== 0) c = spawnSync('schtasks', ['/create', '/f', '/tn', tn, '/sc', 'once', '/st', '23:59', '/it', '/tr', `"${tr}"`], { encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true });
    if (c.status !== 0) throw new Error('建计划任务失败：' + (c.stderr || c.stdout));
    spawnSync('schtasks', ['/run', '/tn', tn], { windowsHide: true });
    const t0 = Date.now();
    while (!fs.existsSync(res) && Date.now() - t0 < timeoutSec * 1000) await sleep(500);
    spawnSync('schtasks', ['/delete', '/f', '/tn', tn], { windowsHide: true });
  }
  await sleep(300);
  const out = readJson(res, null);
  try { fs.unlinkSync(ps1); } catch {}
  if (!out) return { ok: false, error: '桌面会话里的脚本没有返回结果（没人登录桌面？或超时）' };
  return out;
}
const PS_WIN32 = `
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
try { Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes } catch {}
if (-not ('ACW' -as [type])) { Add-Type @"
using System; using System.Runtime.InteropServices;
public class ACW {
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
 [DllImport("user32.dll")] public static extern void mouse_event(int f,int x,int y,int d,int e);
 [DllImport("user32.dll")] public static extern void keybd_event(byte b, byte s, int f, int e);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, int f);
 public struct RECT{public int L,T,R,B;}
 public struct POINT{public int X,Y;}
}
"@ }
function Save-Res($o){ ($o | ConvertTo-Json -Depth 5 -Compress) | Set-Content -LiteralPath $__res -Encoding UTF8 }
function Find-Win($names){ foreach($n in $names){ $p = Get-Process -Name $n -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if($p){ return $p } }; return $null }
function Shot-Screen($file){ $b=[Windows.Forms.SystemInformation]::VirtualScreen; $bmp=New-Object Drawing.Bitmap $b.Width,$b.Height; $g=[Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left,$b.Top,0,0,$bmp.Size); $bmp.Save($file,[Drawing.Imaging.ImageFormat]::Jpeg); $g.Dispose(); $bmp.Dispose() }
function Shot-Win($h,$file){ $r=New-Object ACW+RECT; [void][ACW]::GetWindowRect($h,[ref]$r); $w=$r.R-$r.L; $hh=$r.B-$r.T; if($w -le 0 -or $hh -le 0){ return $false }; $bmp=New-Object Drawing.Bitmap $w,$hh; $g=[Drawing.Graphics]::FromImage($bmp); $dc=$g.GetHdc(); $ok=[ACW]::PrintWindow($h,$dc,2); $g.ReleaseHdc($dc); $bmp.Save($file,[Drawing.Imaging.ImageFormat]::Jpeg); $g.Dispose(); $bmp.Dispose(); return $ok }
# 只信「编辑框」的 Value。Electron 富文本框焦点常落在 Custom/Document(整页) 上，它的 TextPattern 会把整页文字都读出来（2026-12-05 WorkBuddy 实测误报 1086 字草稿），所以那种情况算「读不到」，不算草稿。
function Focused-Text(){ try { $fe=[Windows.Automation.AutomationElement]::FocusedElement; if(-not $fe){ return $null }; $ct=$fe.Current.ControlType; if($ct -ne [Windows.Automation.ControlType]::Edit){ return $null }; $vp=$null; if($fe.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$vp)){ $v=[string]$vp.Current.Value; if($v.Length -gt 3000){ return $null }; return $v }; return $null } catch { return $null } }
function Focused-Info(){ try { $fe=[Windows.Automation.AutomationElement]::FocusedElement; return ('{0}|{1}' -f $fe.Current.ControlType.ProgrammaticName,$fe.Current.Name) } catch { return '' } }
`;
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;
function procNames(a) { const n = [a.process, ...(a.detect?.exeNames || []).map((x) => x.replace(/\.exe$/i, ''))].filter(Boolean); return [...new Set(n)]; }

// ---------------------------------------------------------------- 粘贴路线（剪贴板 + 回车）
async function pasteSend(cfg, a, text, opt = {}) {
  if (!IS_WIN) throw new Error('粘贴路线只能在 Windows 上用');
  const dir = path.join(P.logs(cfg), 'gui'); fs.mkdirSync(dir, { recursive: true });
  const tf = path.join(dir, `text-${Date.now()}.txt`); fs.writeFileSync(tf, text, 'utf8');
  const shot = opt.shot || path.join(P.logs(cfg), `发送截图-${a.key}-${Date.now()}.jpg`);
  const click = (opt.clickAt || a.paste?.clickAt) || null;
  // preClicks：粘贴前先点的位置（窗口内比例坐标），比如先点「新建任务」开一个新对话，保证输入框在固定位置
  const pre = (opt['no-new-chat'] ? [] : (a.paste?.preClicks || []));
  const preJs = pre.map((c) => `$rc=New-Object ACW+RECT; [void][ACW]::GetWindowRect($h,[ref]$rc); [void][ACW]::SetCursorPos([int]($rc.L+($rc.R-$rc.L)*${Number(c[0])}),[int]($rc.T+($rc.B-$rc.T)*${Number(c[1])})); [ACW]::mouse_event(2,0,0,0,0); [ACW]::mouse_event(4,0,0,0,0); Start-Sleep -Milliseconds ${Number(c[2] || 1200)}`).join('\n  ');
  const body = `${PS_WIN32}
$r=@{ ok=$false; agent=${psq(a.key)}; shot=${psq(shot)} }
try {
  $text=[IO.File]::ReadAllText(${psq(tf)},[Text.Encoding]::UTF8)
  $p=Find-Win @(${procNames(a).map(psq).join(',')})
  if(-not $p){ throw '没找到这个软件的窗口（没开？或最小化到托盘了）' }
  $h=$p.MainWindowHandle; $prev=[ACW]::GetForegroundWindow()
  $pt=New-Object ACW+POINT; [void][ACW]::GetCursorPos([ref]$pt)
  if([ACW]::IsIconic($h)){ [void][ACW]::ShowWindow($h,9) }
  [ACW]::keybd_event(0x12,0,0,0); [void][ACW]::SetForegroundWindow($h); [ACW]::keybd_event(0x12,0,2,0)
  Start-Sleep -Milliseconds 700
  if([ACW]::GetForegroundWindow() -ne $h){ throw '没能把窗口切到前台（可能被别的全屏程序挡住）' }
  ${preJs}
  ${click ? `$rc=New-Object ACW+RECT; [void][ACW]::GetWindowRect($h,[ref]$rc); $x=[int]($rc.L+($rc.R-$rc.L)*${Number(click[0])}); $y=[int]($rc.T+($rc.B-$rc.T)*${Number(click[1])}); [void][ACW]::SetCursorPos($x,$y); [ACW]::mouse_event(2,0,0,0,0); [ACW]::mouse_event(4,0,0,0,0); Start-Sleep -Milliseconds 500; $r.clicked="$x,$y"` : ''}
  $r.focus=Focused-Info
  $before=Focused-Text
  $r.draftReadable = ($before -ne $null)
  if($before -ne $null -and $before.Trim().Length -gt 0 ${opt.force ? '-and $false' : ''}){
    $r.blocked='输入框里已经有文字（可能是没发的草稿），没动'; $r.draftLen=$before.Trim().Length
    Shot-Screen ${psq(shot)}; [void][ACW]::SetForegroundWindow($prev); Save-Res $r; return
  }
  $old=$null; $hadText=$false
  try { if([Windows.Forms.Clipboard]::ContainsText()){ $old=[Windows.Forms.Clipboard]::GetText(); $hadText=$true } } catch {}
  [Windows.Forms.Clipboard]::SetText($text)
  Start-Sleep -Milliseconds 200
  [Windows.Forms.SendKeys]::SendWait('^v'); Start-Sleep -Milliseconds 900
  $mid=Focused-Text; $r.pastedReadable=($mid -ne $null); if($mid -ne $null){ $r.pastedLen=$mid.Trim().Length }
  ${opt.noEnter ? '' : `[Windows.Forms.SendKeys]::SendWait('{ENTER}'); Start-Sleep -Milliseconds 1800`}
  $after=Focused-Text; if($after -ne $null){ $r.afterLen=$after.Trim().Length; $r.cleared=($after.Trim().Length -eq 0) }
  try { if($hadText){ [Windows.Forms.Clipboard]::SetText($old) } else { [Windows.Forms.Clipboard]::Clear() } ; $r.clipboardRestored=$true } catch { $r.clipboardRestored=$false }
  Shot-Screen ${psq(shot)}
  Start-Sleep -Milliseconds 200
  if($prev -ne [IntPtr]::Zero -and $prev -ne $h){ [void][ACW]::SetForegroundWindow($prev) }
  [void][ACW]::SetCursorPos($pt.X,$pt.Y)
  $r.ok=$true
} catch { $r.error=$_.Exception.Message }
Save-Res $r
`;
  const out = await runInDesktop(cfg, body, 60);
  try { fs.unlinkSync(tf); } catch {}
  return out;
}
async function windowShot(cfg, a, file) {
  const body = `${PS_WIN32}
$r=@{ ok=$false; file=${psq(file)} }
try { $p=Find-Win @(${procNames(a).map(psq).join(',')}); if(-not $p){ throw '没找到窗口' }; $r.title=$p.MainWindowTitle; $r.ok=Shot-Win $p.MainWindowHandle ${psq(file)} } catch { $r.error=$_.Exception.Message }
Save-Res $r`;
  return runInDesktop(cfg, body, 40);
}

// ---------------------------------------------------------------- CDP 路线
async function cdpList(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  return r.json();
}
class Cdp {
  static async connect(wsUrl) {
    const c = new Cdp(); c.ws = new WebSocket(wsUrl); c.id = 0; c.pending = new Map();
    await new Promise((res, rej) => { c.ws.onopen = res; c.ws.onerror = () => rej(new Error('CDP WebSocket 连接失败')); setTimeout(() => rej(new Error('CDP 连接超时')), 5000); });
    c.ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && c.pending.has(m.id)) { const p = c.pending.get(m.id); c.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } };
    return c;
  }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((res, rej) => { this.pending.set(id, { res, rej }); setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('CDP 超时：' + method)); } }, 15000); }); }
  async eval(expr) { const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('页面脚本出错：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; }
  close() { try { this.ws.close(); } catch {} }
}
const GENERIC_INPUTS = ['textarea:not([readonly])', '[contenteditable="true"]', 'input[type="text"]'];
function jsFind(sels) {
  return `const __acFind = () => { for (const s of ${JSON.stringify(sels)}) { const els=[...document.querySelectorAll(s)].filter(e=>{const r=e.getBoundingClientRect(); return r.width>0&&r.height>0;}); if (els.length) return { el: els[els.length-1], sel: s }; } return null; };
const __acText = (el) => (el.tagName==='TEXTAREA'||el.tagName==='INPUT') ? el.value : (el.innerText||'');`;
}
function cdpSels(a) { return (a.cdp && a.cdp.input && a.cdp.input.length) ? a.cdp.input : GENERIC_INPUTS; }
async function cdpOpen(a, port) {
  const list = await cdpList(port);
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  let cand = a.cdp?.urlMatch ? pages.filter((t) => t.url.includes(a.cdp.urlMatch)) : pages;
  if (!cand.length) cand = pages;
  for (const t of cand) {
    const c = await Cdp.connect(t.webSocketDebuggerUrl);
    try { const ok = await c.eval(`(() => { ${jsFind(cdpSels(a))} return !!__acFind(); })()`); if (ok) return { c, target: t }; } catch {}
    c.close();
  }
  throw new Error(`调试口 ${port} 上没找到带输入框的页面（${pages.length} 个页面）`);
}
async function cdpProbe(a, port) {
  const { c, target } = await cdpOpen(a, port);
  try {
    const v = await c.eval(`(() => { ${jsFind(cdpSels(a))} const f=__acFind(); if(!f) return {hasInput:false};
      const busySel=${JSON.stringify(a.cdp?.busy || '')}; const replySel=${JSON.stringify(a.cdp?.reply || '')};
      return { hasInput:true, sel:f.sel, tag:f.el.tagName, draftLen:__acText(f.el).trim().length,
        busy: ${jsBusy(a)},
        replyCount: replySel ? document.querySelectorAll(replySel).length : null }; })()`);
    return { port, url: target.url, title: target.title, ...v };
  } finally { c.close(); }
}
const DEFAULT_BUSY_TEXT = ['正在生成', '正在思考', '停止生成'];
function jsBusy(a) {
  const sel = a.cdp?.busy || ''; const words = a.cdp?.busyText || DEFAULT_BUSY_TEXT;
  return `(() => { const sel=${JSON.stringify(sel)}; if (sel && document.querySelector(sel)) { const el=document.querySelector(sel); const r=el.getBoundingClientRect(); if (r.width>0&&r.height>0) return true; }
    const t=(document.body.innerText||'').slice(-4000); return ${JSON.stringify(words)}.some(w => t.includes(w)); })()`;
}
// 发送按钮兜底：输入框同一行、靠右的那个按钮（批量驱动豆包连续出图时验证过的定位法）
function jsSendBtnGeom(sels) {
  return `(() => { ${jsFind(sels)} const f=__acFind(); if(!f) return null; const ir=f.el.getBoundingClientRect();
    const cs=[...document.querySelectorAll('button,[role=button]')].map(b=>{const r=b.getBoundingClientRect(); const inRow=r.top>ir.top-90&&r.bottom<ir.bottom+90; const right=r.left>ir.right-160; return {b,r,score:(inRow?2:0)+(right?2:0)-Math.abs(r.width-r.height)/100};})
      .filter(o=>o.score>=4&&o.r.width>10&&o.r.height>10&&!o.b.disabled); cs.sort((x,y)=>y.score-x.score); return cs.length ? cs[0].b : null; })()`;
}
async function realClick(c, expr) {
  const pt = await c.eval(`(() => { const el=${expr}; if(!el) return null; el.scrollIntoView({block:'center'}); const r=el.getBoundingClientRect(); if(!r.width||!r.height||el.disabled) return null; return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)}; })()`);
  if (!pt) return false;
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  return true;
}
const norm = (s) => String(s || '').replace(/\s+/g, '');
// 去掉结尾的结束标记行（聊天软件常把标记排版成「项目 - T1-DONE」，按去空格后比较）
function stripMarker(text, marker) { const lines = String(text || '').split(/\r?\n/); while (lines.length && (!lines[lines.length - 1].trim() || norm(lines[lines.length - 1]).includes(norm(marker)))) lines.pop(); return lines.join('\n').trim(); }
async function cdpSend(a, port, text, opt = {}) {
  const pre = await cdpProbe(a, port);
  pre.busy = pre.busy || false;
  if (!pre.hasInput) return { ok: false, error: '没找到输入框', pre };
  if (pre.draftLen > 0 && !opt.force) return { ok: false, blocked: '输入框里有没发出去的文字（可能是他的草稿），没动', pre };
  if (pre.busy && !opt.force) return { ok: false, blocked: '这个软件正在回复别的内容，没动', pre };
  const { c } = await cdpOpen(a, port);
  try {
    if (opt.newChat !== false && a.cdp?.newChat) {
      const ok = await c.eval(a.cdp.newChat); await sleep(2000);
      if (!ok) return { ok: false, error: '没点到「新对话」，为了不打扰他当前对话，停下了', pre };
    }
    const S = jsFind(cdpSels(a));
    const baseline = a.cdp?.reply ? await c.eval(`document.querySelectorAll(${JSON.stringify(a.cdp.reply)}).length`) : null;
    const baseImgs = await c.eval(`[...document.querySelectorAll('img')].map(i=>(i.currentSrc||i.src||'').slice(0,300)).filter(Boolean).slice(-300)`);
    const f = await c.eval(`(() => { ${S} const f=__acFind(); if(!f) return null; const el=f.el; el.focus();
      if(el.tagName==='TEXTAREA'||el.tagName==='INPUT'){ el.setSelectionRange(el.value.length, el.value.length); }
      else { const r=document.createRange(); r.selectNodeContents(el); r.collapse(false); const s=getSelection(); s.removeAllRanges(); s.addRange(r); }
      return { len: __acText(el).trim().length, active: document.activeElement===el || el.contains(document.activeElement) }; })()`);
    if (!f) return { ok: false, error: '新对话里没找到输入框' };
    // 真鼠标点一下输入框（富文本框只认真实点击后的焦点）
    await realClick(c, `(() => { ${S} const f=__acFind(); return f ? f.el : null; })()`); await sleep(350);
    if (f.len > 0 && !opt.force) return { ok: false, blocked: '新对话的输入框里已经有文字，没动' };
    await c.send('Input.insertText', { text });
    await sleep(500);
    const typed = await c.eval(`(() => { ${S} const f=__acFind(); return f ? __acText(f.el) : null; })()`);
    const want = norm(text).slice(0, 40);
    if (!typed || !norm(typed).includes(want)) {
      await c.eval(`(() => { ${S} const f=__acFind(); if(!f) return; f.el.focus(); if(f.el.tagName==='TEXTAREA'||f.el.tagName==='INPUT'){ f.el.value=''; f.el.dispatchEvent(new Event('input',{bubbles:true})); } else { document.execCommand('selectAll'); document.execCommand('delete'); } })()`);
      return { ok: false, error: '字没打进输入框（核对失败），已清掉打了一半的内容，没发送', typedLen: (typed || '').length };
    }
    if (opt.noEnter) return { ok: true, sent: false, typedLen: typed.length, baseline, note: '只打字没发送（--no-enter）' };
    let via = 'enter';
    if (a.cdp?.sendButton && await realClick(c, `document.querySelector(${JSON.stringify(a.cdp.sendButton)})`)) via = 'button';
    else if (a.cdp?.sendButton !== null && a.cdp?.geomSend !== false && await realClick(c, jsSendBtnGeom(cdpSels(a)))) via = 'button-geom';
    else {
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    }
    let cleared = false;
    for (let i = 0; i < 16 && !cleared; i++) { await sleep(500); const t = await c.eval(`(() => { ${S} const f=__acFind(); return f ? __acText(f.el) : ''; })()`); cleared = norm(t).length === 0; }
    return cleared ? { ok: true, sent: true, via, typedLen: typed.length, baseline, baseImgs } : { ok: false, sent: 'unknown', via, error: '按了发送但输入框没清空——可能没发出去。不要重复发，先 probe/截图看一眼', baseline };
  } finally { c.close(); }
}
// 等回复结束：新回复出现 + 不在生成 + 连续几轮内容不变（批量驱动豆包连续出图时验证过的等法）；可顺手把新出现的大图拉回来
async function cdpCollect(a, port, baseline, marker, timeoutSec, opt = {}) {
  const t0 = Date.now(); let last = null, stable = 0, lastImgs = -1;
  const baseImgs = new Set(opt.baseImgs || []);
  while (Date.now() - t0 < timeoutSec * 1000) {
    await sleep(opt.pollMs || 4000);
    let st;
    try {
      const { c } = await cdpOpen(a, port);
      try {
        st = await c.eval(`(() => { const ns=[...document.querySelectorAll(${JSON.stringify(a.cdp.reply)})];
          const imgs=[...document.querySelectorAll('img')].filter(i=>i.naturalWidth>=${opt.minImg || 512}&&i.naturalHeight>=${opt.minImg || 512}).map(i=>i.currentSrc||i.src);
          return { n: ns.length, last: ns.length ? (ns[ns.length-1].innerText||'').trim() : '', busy: ${jsBusy(a)}, imgs }; })()`);
        st.newImgs = st.imgs.filter((x) => !baseImgs.has(x.slice(0, 300)));
        if (opt.imagesDir && !st.busy && st.newImgs.length && st.newImgs.length === lastImgs && (st.n > (baseline || 0))) {
          fs.mkdirSync(opt.imagesDir, { recursive: true }); let k = 0;
          for (const src of st.newImgs) {
            const b64 = await c.eval(`(async()=>{ try { const r=await fetch(${JSON.stringify(src)}); const u=new Uint8Array(await r.arrayBuffer()); let s=''; for(let i=0;i<u.length;i+=8192){ s+=String.fromCharCode.apply(null,u.subarray(i,i+8192)); } return btoa(s); } catch(e) { return null; } })()`);
            if (!b64) continue; const raw = Buffer.from(b64, 'base64');
            const ext = raw[0] === 0x89 ? 'png' : (raw[0] === 0xFF ? 'jpg' : (raw[0] === 0x52 ? 'webp' : (raw[0] === 0x47 ? 'gif' : 'bin')));
            fs.writeFileSync(path.join(opt.imagesDir, `图${++k}.${ext}`), raw);
          }
          st.saved = k;
        }
        lastImgs = st.newImgs.length;
      } finally { c.close(); }
    } catch (e) { continue; }
    if (st.n <= (baseline || 0) || st.busy) { stable = 0; continue; }
    if (marker && norm(st.last).includes(norm(marker))) return { ok: true, text: st.last, by: 'marker', images: st.saved || 0 };
    if (st.last === last && st.last) stable++; else stable = 0;
    last = st.last;
    if (stable >= (opt.stableRounds || 3) && (!opt.imagesDir || !st.newImgs.length || st.saved !== undefined)) return { ok: true, text: st.last, by: 'stable', images: st.saved || 0 };
  }
  return { ok: false, text: last, error: '等回复超时' };
}

// ---------------------------------------------------------------- 命令行路线
function cliRun(cfg, a, prompt, cwd, timeoutSec) {
  const cli = a.cli;
  if (!cli) throw new Error(`${a.name} 没有配置命令行`);
  const env = { ...process.env, ...(cli.env || {}) };
  let cmd, args, opts = { cwd, env, windowsHide: true };
  if (cli.kind === 'node') { cmd = cfg.node; args = [cli.script, ...(cli.args || []), prompt]; }
  else if (cli.kind === 'cmd') {
    if (/["\r\n%^&|<>]/.test(prompt)) throw new Error('给批处理的提示词不能有双引号、换行或 % ^ & | < > 这些符号');
    if (IS_WIN) { cmd = process.env.ComSpec || 'cmd.exe'; args = ['/d', '/s', '/c', `"${[`"${cli.cmd}"`, ...(cli.args || []).map((x) => /\s/.test(x) ? `"${x}"` : x), `"${prompt}"`].join(' ')}"`]; opts.windowsVerbatimArguments = true; }
    else { cmd = cli.cmd; args = [...(cli.args || []), prompt]; }
  } else if (cli.kind === 'exec') { cmd = cli.cmd; args = [...(cli.args || []), prompt]; }
  else throw new Error(`命令行类型 ${cli.kind} 还没接（只支持 node / cmd / exec）`);
  return new Promise((resolve) => {
    const t0 = Date.now(); let out = '';
    const p = spawn(cmd, args, opts);
    const kill = setTimeout(() => { try { IS_WIN ? spawnSync('taskkill', ['/pid', String(p.pid), '/t', '/f']) : p.kill('SIGKILL'); } catch {} }, timeoutSec * 1000);
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('error', (e) => { clearTimeout(kill); resolve({ code: -1, out: String(e.message), sec: 0 }); });
    p.on('close', (code) => { clearTimeout(kill); resolve({ code, out, sec: Math.round((Date.now() - t0) / 1000) }); });
  });
}
const pointerLine = (file) => `请先完整读取这个文件，它是你这一轮的全部任务说明，严格照做：${file}`;

// ---------------------------------------------------------------- 发送（统一入口）
// 默认路线 = 可见窗口（window）：调试口通就走 CDP 往窗口输入框打字，不通就走桌面剪贴板粘贴+回车。
// 命令行无头（cli）只在 --route cli 或配置里明写 route:"cli" 时才用——用户看不见它在动。
async function resolveRoute(a, opt) {
  let route = opt.route || a.route || 'window';
  if (route === 'window') {
    const port = Number(opt.port || a.cdp?.port);
    if (port) { try { await cdpList(port); return 'cdp'; } catch {} }
    return (a.exe || a.process) ? 'paste' : 'manual';
  }
  return route;
}
function selfKey(cfg) { return process.env.AC_SELF || cfg.self || null; }
async function deliverText(cfg, a, { file, text, route, opt }) {
  if (selfKey(cfg) && a.key === selfKey(cfg) && !opt.route) throw new Error(`「${a.name}」就是主调度自己（配置 self / 环境变量 AC_SELF），不能往自己窗口里发。这一步请主调度自己做，或者派给别的 AI。`);
  route = await resolveRoute(a, { ...opt, route: route || opt.route });
  const body = text ?? (a.canWriteFiles ? pointerLine(file) : fs.readFileSync(file, 'utf8'));
  if (route === 'cli') {
    const r = await cliRun(cfg, a, a.canWriteFiles ? pointerLine(file) : body, P.agent(cfg, a), Number(opt.timeout || cfg.defaults.timeoutSec));
    const fin = [...r.out.matchAll(/"type":"final".*?"text":"((?:[^"\\]|\\.)*)"/g)].pop();
    return { ok: r.code === 0, route, code: r.code, sec: r.sec, tail: fin ? JSON.parse('"' + fin[1] + '"') : r.out.slice(-1500) };
  }
  if (route === 'cdp') {
    const port = Number(opt.port || a.cdp?.port);
    const r = await cdpSend(a, port, body, { force: !!opt.force, noEnter: !!opt['no-enter'], newChat: opt['no-new-chat'] ? false : undefined });
    return { route, port, ...r };
  }
  if (route === 'paste') {
    const r = await pasteSend(cfg, a, body, { force: !!opt.force, noEnter: !!opt['no-enter'], clickAt: opt.click ? String(opt.click).split(',').map(Number) : null });
    return { route, ...r };
  }
  return { ok: false, route, manual: true, note: `「${a.name}」没有自动连接口（route=${route}）。请主调度自己做，或把这段话交给他：${a.canWriteFiles ? pointerLine(file) : '(任务单全文见 ' + file + ')'}` };
}

// ---------------------------------------------------------------- 命令
const CMD = {};
CMD.help = () => console.log(`AI共同编译 ac ${VERSION}
  init                              建总工作区和每个 AI 的文件夹（只新建，不覆盖）
  scan [--detect] [--save]          看每个 AI：装没装、开没开、调试口、命令行；--detect 自动找安装位置，--save 写进 agents.local.json
  ports                             列出本机所有带调试口启动的程序
  probe <AI>                        只读：看输入框有没有草稿、是否忙（调试口路线）
  open <AI>                         在用户桌面打开这个软件的窗口（开着就切到前台；不重启）
  shot <AI> [--out 文件]            只截这个软件的窗口（不抢前台）
  send <AI> (--text 文字|--file 文件) [--route window|cdp|paste|cli] [--no-enter] [--no-new-chat] [--force]
  new <项目> --goal "总目标"
  order <项目> --to <AI> [--reviewer <AI>] --title "标题" --do "要做什么|@文件" --accept "标准1|标准2" [--inputs 文件1,文件2] [--images]
  dispatch <任务编号> [--dry] [--route cli]   默认发进该软件开着的窗口（调试口通走 cdp，否则粘贴）；--route cli 才走后台命令行
  wait <任务编号> [--timeout 秒] [--review]   等交卷（读发件箱的 ${STATUS_FILE}）/ 等审查结果
  review <任务编号> --by <AI> [--no-send]      把成品拷给审查员并发审查单
  redo <任务编号>                    审查 fail 后带着意见重写任务单（不超过 maxAttempts 次）
  deliver <任务编号>                 审查 pass 后把成品拷到 项目\\<项目>\\交付\\
  status [项目]                      看进度，刷新 任务板.md
  enable <AI> [--port N] [--restart [--force]]  生成带调试口的启动脚本；--restart 先查窗口没草稿再关掉重开并等调试口通
  run <项目> [--task 编号] [--reviewer AI] [--once]   接力：派活→等交卷→交叉审查→pass 交付 / fail 打回，一个接一个
  selftest [--chrome 浏览器路径]      逻辑自测；给了浏览器就连调试口路线一起端到端测
通用参数：--root 总工作区  --config 配置  --local 私人配置  --json 输出 JSON`);

CMD.init = (cfg, { opt }) => {
  const created = [];
  mkdirp(cfg.root, created);
  const d = P.disp(cfg);
  for (const s of ['项目', '日志', '启动脚本']) mkdirp(path.join(d, s), created);
  writeIfAbsent(path.join(d, 'README.md'), `# 00 总调度\n\n主调度 AI 的工作区。这里放：\n- 任务板.md：所有任务的进度（ac 自动刷新）\n- 项目\\<项目名>\\：PLAN.md、tasks.json、交付\\\n- 日志\\：ac 的运行日志、发送截图\n- 启动脚本\\：ac enable 生成的“带调试口启动”脚本\n- agents.local.json：你自己电脑的配置（私人，别公开）\n\n主调度的工作目录要选**总工作区根目录**（${cfg.root}），这样它才能往每个 AI 的收件箱里放单子。\n`, created);
  if (IS_WIN) writeIfAbsent(path.join(d, 'ac.cmd'), `@echo off\r\nchcp 65001 >nul\r\n"${cfg.node}" "${path.join(HERE, 'ac.mjs')}" %*\r\n`, created);
  for (const a of cfg.agents.filter((x) => x.enabled !== false)) {
    for (const s of Object.values(SUB)) mkdirp(path.join(P.agent(cfg, a), s), created);
    writeIfAbsent(path.join(P.agent(cfg, a), 'AGENTS.md'), agentsMd(cfg, a), created);
  }
  refreshBoard(cfg);
  logLine(cfg, `init 新建 ${created.length} 项`);
  out(opt, { root: cfg.root, created }, () => `总工作区：${cfg.root}\n新建 ${created.length} 项${created.length ? '：\n  ' + created.map((x) => path.relative(cfg.root, x) || '.').join('\n  ') : '（全都已经有了，什么都没动）'}`);
};

async function detectAgents(cfg) {
  const found = {};
  if (!IS_WIN) return found;
  const lnkDirs = ['%USERPROFILE%\\Desktop', '%PUBLIC%\\Desktop', '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs', '%ProgramData%\\Microsoft\\Windows\\Start Menu\\Programs'].map(expandEnv);
  let lnks = [];
  try {
    const j = ps(`$sh=New-Object -ComObject WScript.Shell; $o=@(); foreach($d in @(${lnkDirs.map(psq).join(',')})){ if(Test-Path -LiteralPath $d){ Get-ChildItem -LiteralPath $d -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object { try { $l=$sh.CreateShortcut($_.FullName); $o += [pscustomobject]@{ n=$_.BaseName; t=$l.TargetPath } } catch {} } } }; $o | ConvertTo-Json -Compress`, 120000);
    lnks = JSON.parse(j || '[]'); if (!Array.isArray(lnks)) lnks = [lnks];
  } catch {}
  const procs = winProcs();
  for (const a of cfg.agents) {
    const d = a.detect || {}; const names = (d.exeNames || []).map((x) => x.toLowerCase());
    let hit = null, via = null;
    for (const pr of procs) if (pr.ExecutablePath && names.includes(path.basename(pr.ExecutablePath).toLowerCase())) { hit = pr.ExecutablePath; via = '正在运行的进程'; break; }
    if (!hit) for (const l of lnks) if (l.t && names.includes(path.basename(l.t).toLowerCase()) && fs.existsSync(l.t)) { hit = l.t; via = `快捷方式「${l.n}」`; break; }
    if (!hit) for (const l of lnks) if (l.t && (d.shortcutNames || []).some((s) => l.n.toLowerCase() === s.toLowerCase()) && /\.exe$/i.test(l.t) && fs.existsSync(l.t)) { hit = l.t; via = `快捷方式「${l.n}」`; break; }
    if (!hit) for (const c of (d.commonPaths || [])) { const p = expandEnv(c); if (fs.existsSync(p)) { hit = p; via = '常见安装目录'; break; } }
    if (hit) found[a.key] = { exe: hit, via };
  }
  return found;
}
CMD.scan = async (cfg, { opt }) => {
  const det = opt.detect ? await detectAgents(cfg) : {};
  const procs = winProcs();
  const rows = [];
  for (const a of cfg.agents) {
    const exe = a.exe || det[a.key]?.exe || null;
    const names = procNames(a).map((x) => x.toLowerCase());
    const mine = procs.filter((p) => names.includes(String(p.Name || '').replace(/\.exe$/i, '').toLowerCase()));
    const portLive = (() => { for (const p of mine) { const m = /--remote-debugging-port=(\d+)/.exec(p.CommandLine || ''); if (m) return Number(m[1]); } return null; })();
    let cdpOk = false; const port = portLive || a.cdp?.port;
    if (port) { try { await cdpList(port); cdpOk = true; } catch {} }
    const a2 = normalizeAgent({ ...a, exe, cli: a.cli ? JSON.parse(JSON.stringify(a.cli)) : null });
    const cliPath = a2.cli && (a2.cli.cmd || a2.cli.script || a2.cli.exe);
    rows.push({ key: a.key, name: a.name, enabled: a.enabled !== false, exe, exeExists: !!(exe && fs.existsSync(exe)), detectedVia: det[a.key]?.via || (a.exe ? '配置' : null),
      running: mine.length > 0, cdpPortInCmdline: portLive, cdpReachable: cdpOk ? port : null,
      cli: cliPath ? { path: cliPath, exists: fs.existsSync(cliPath), tested: a2.cli.tested !== false } : null,
      folder: fs.existsSync(P.agent(cfg, a)), route: a.route, suggested: suggestRoute(a, { cdpOk, cliExists: !!(cliPath && fs.existsSync(cliPath)) }) });
  }
  if (opt.save && Object.keys(det).length) {
    const lf = cfg._rootLocal; const local = readJson(lf, { agents: [] }); local.agents = local.agents || [];
    for (const [k, v] of Object.entries(det)) { const i = local.agents.findIndex((x) => x.key === k); if (i >= 0) { if (!local.agents[i].exe) local.agents[i].exe = v.exe; } else local.agents.push({ key: k, exe: v.exe }); }
    writeJson(lf, local);
  }
  out(opt, rows, () => rows.map((r) => `${r.enabled ? '' : '(停用) '}${r.name}[${r.key}]  安装:${r.exeExists ? '有' : '没找到'}${r.detectedVia ? '(' + r.detectedVia + ')' : ''}  在运行:${r.running ? '是' : '否'}  调试口:${r.cdpReachable ? r.cdpReachable + '通' : (r.cdpPortInCmdline ? r.cdpPortInCmdline + '不通' : '没开')}  命令行:${r.cli ? (r.cli.exists ? '有' + (r.cli.tested ? '' : '(未实测)') : '路径不存在') : '无'}  文件夹:${r.folder ? '有' : '没建'}  当前路线:${r.route}  建议:${r.suggested}`).join('\n') + (opt.save ? `\n已写入 ${cfg._rootLocal}` : ''));
};
function suggestRoute(a, { cdpOk, cliExists }) {
  if (a.route === 'ssh') return 'ssh';
  const vis = cdpOk ? '窗口(cdp)' : ((a.exe || a.process) ? '窗口(paste)' : 'manual');
  return vis + (a.cli && cliExists ? '，备用:cli' + (a.cli.tested === false ? '(未实测)' : '') : '');
}
CMD.ports = async (cfg, { opt }) => {
  const procs = winProcs(); const seen = new Map();
  for (const p of procs) { const m = /--remote-debugging-port=(\d+)/.exec(p.CommandLine || ''); if (m && !/--type=/.test(p.CommandLine)) seen.set(Number(m[1]), p.Name); }
  for (const p of procs) { const m = /--remote-debugging-port=(\d+)/.exec(p.CommandLine || ''); if (m && !seen.has(Number(m[1]))) seen.set(Number(m[1]), p.Name); }
  const rows = [];
  for (const [port, name] of seen) { let pages = null; try { pages = (await cdpList(port)).filter((t) => t.type === 'page').map((t) => t.title || t.url).slice(0, 5); } catch {} rows.push({ port, process: name, reachable: !!pages, pages }); }
  out(opt, rows, () => rows.length ? rows.map((r) => `${r.port}  ${r.process}  ${r.reachable ? '通：' + r.pages.join(' / ') : '不通'}`).join('\n') : '没有程序带调试口启动。');
};
CMD.probe = async (cfg, { pos, opt }) => {
  const a = getAgent(cfg, pos[0]); const port = Number(opt.port || a.cdp?.port);
  if (!port) throw new Error(`${a.name} 没配调试口`);
  const r = await cdpProbe(a, port);
  out(opt, r, () => `${a.name} 调试口 ${port}：页面「${r.title}」\n输入框：${r.hasInput ? '找到(' + r.sel + ')' : '没找到'}  里面已有文字：${r.draftLen || 0} 字${r.draftLen ? '（有草稿，发送会被拦下）' : ''}  正在回复：${r.busy ? '是' : '否'}${r.replyCount !== null ? '  回复条数：' + r.replyCount : ''}`);
};
CMD.shot = async (cfg, { pos, opt }) => {
  const a = getAgent(cfg, pos[0]); const f = opt.out || path.join(P.logs(cfg), `窗口截图-${a.key}-${Date.now()}.jpg`);
  const r = await windowShot(cfg, a, f); out(opt, r, () => r.ok ? `已截图：${f}（窗口标题：${r.title}）` : `截图失败：${r.error}`);
};
// 在用户桌面上把软件窗口打开（已经开着就只切到前台）。不关、不重启。
CMD.open = async (cfg, { pos, opt }) => {
  const a = getAgent(cfg, pos[0]); if (!a.exe) throw new Error(`${a.name} 没配 exe`);
  const r = await runInDesktop(cfg, `${PS_WIN32}
$r=@{ ok=$false }; try { $p=Find-Win @(${procNames(a).map(psq).join(',')})
 if($p){ if([ACW]::IsIconic($p.MainWindowHandle)){ [void][ACW]::ShowWindow($p.MainWindowHandle,9) }; [ACW]::keybd_event(0x12,0,0,0); [void][ACW]::SetForegroundWindow($p.MainWindowHandle); [ACW]::keybd_event(0x12,0,2,0); $r.already=$true; $r.ok=$true }
 else { Start-Process -FilePath ${psq(a.exe)} ${a.exeArgs ? '-ArgumentList ' + psq(a.exeArgs) : ''} -WorkingDirectory ${psq(path.dirname(a.exe))}; for($i=0;$i -lt 40;$i++){ Start-Sleep 1; $p=Find-Win @(${procNames(a).map(psq).join(',')}); if($p){ $r.ok=$true; $r.title=$p.MainWindowTitle; break } } if(-not $r.ok){ $r.error='启动了但 40 秒内没看到窗口' } } } catch { $r.error=$_.Exception.Message }; Save-Res $r`, 70);
  out(opt, r, () => r.ok ? `${a.name} 窗口${r.already ? '本来就开着，已切到前台' : '已在桌面打开'}` : `打开失败：${r.error}`);
};
CMD.send = async (cfg, { pos, opt }) => {
  const a = getAgent(cfg, pos[0]);
  const text = opt.file ? fs.readFileSync(opt.file, 'utf8') : textArg(opt.text);
  if (!text.trim()) throw new Error('没有要发的内容（--text 或 --file）');
  const r = await deliverText(cfg, a, { text, route: opt.route, opt });
  logLine(cfg, `send ${a.key} via ${r.route}: ${JSON.stringify(r).slice(0, 300)}`);
  out(opt, r, () => fmtSend(a, r));
};
function fmtSend(a, r) {
  if (r.blocked) return `没发：${r.blocked}${r.shot ? '（截图 ' + r.shot + '）' : ''}`;
  if (r.manual) return r.note;
  if (r.route === 'cli') return `${a.name} 命令行跑完：退出码 ${r.code}，${r.sec} 秒\n${r.tail}`;
  if (r.ok) return `已发给 ${a.name}（${r.route}${r.via ? '/' + r.via : ''}）${r.route === 'paste' ? `  草稿检查:${r.draftReadable ? '查过了' : '读不到输入框，没法查'}  发后清空:${r.cleared === undefined ? '读不到' : (r.cleared ? '是' : '否')}  剪贴板已还原:${r.clipboardRestored ? '是' : '否'}  截图:${r.shot}` : ''}`;
  return `发送失败：${r.error || JSON.stringify(r)}`;
}
CMD.new = (cfg, { pos, opt }) => {
  const proj = safeName(pos[0]); const d = P.project(cfg, proj);
  if (fs.existsSync(path.join(d, 'tasks.json'))) throw new Error(`项目已存在：${proj}`);
  fs.mkdirSync(path.join(d, '交付'), { recursive: true });
  writeIfAbsent(path.join(d, 'PLAN.md'), planTemplate(proj, textArg(opt.goal)));
  saveProj(cfg, { project: proj, goal: textArg(opt.goal), created: now(), seq: 0, tasks: {} });
  logLine(cfg, `new ${proj}`);
  out(opt, { project: proj, dir: d }, () => `项目已建：${d}`);
};
CMD.order = (cfg, { pos, opt }) => {
  const proj = safeName(pos[0]); const pj = loadProj(cfg, proj);
  const a = getAgent(cfg, opt.to);
  if (a.enabled === false) throw new Error(`${a.name} 在配置里是停用的`);
  const id = `${proj}-T${++pj.seq}`;
  const inputs = opt.inputs ? String(opt.inputs).split(',').map((s) => s.trim()).filter(Boolean) : [];
  const t = { id, to: a.key, title: textArg(opt.title), do: textArg(opt.do), accept: String(textArg(opt.accept)).split(/\||\n/).map((s) => s.trim()).filter(Boolean), inputs, attempt: 1, state: 'ordered', created: now(), reviewer: opt.reviewer ? getAgent(cfg, opt.reviewer).key : undefined, wantImages: !!opt.images };
  if (t.reviewer === a.key) throw new Error('交叉审查：审查员不能是作者本人');
  if (inputs.length) { const md = path.join(P.inbox(cfg, a), id + '-材料'); fs.mkdirSync(md, { recursive: true }); for (const f of inputs) fs.copyFileSync(f, path.join(md, path.basename(f))); }
  const f = path.join(P.inbox(cfg, a), id + '.md'); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, orderText(cfg, a, t, pj), 'utf8'); t.orderFile = f; hist(t, `写任务单给 ${a.name}`);
  pj.tasks[id] = t; saveProj(cfg, pj); logLine(cfg, `order ${id} -> ${a.key}`);
  out(opt, { id, orderFile: f }, () => `任务 ${id} 已写好：${f}\n下一步：ac dispatch ${id}`);
};
function findTask(cfg, id) { const pj = loadProj(cfg, projOf(id)); const t = pj.tasks[id]; if (!t) throw new Error(`没有这个任务：${id}`); return { pj, t }; }
CMD.dispatch = async (cfg, { pos, opt }) => {
  const { pj, t } = findTask(cfg, pos[0]); const a = getAgent(cfg, t.to);
  if (fs.existsSync(path.join(P.outbox(cfg, a), t.id, STATUS_FILE))) throw new Error(`${t.id} 发件箱里已经有状态文件了，别重复派；要重做用 ac redo`);
  if (opt.dry) { const rr = await resolveRoute(a, opt); return out(opt, { route: rr, orderFile: t.orderFile }, () => `将通过 ${rr} 发给 ${a.name}：${a.canWriteFiles ? pointerLine(t.orderFile) : '任务单全文'}`); }
  t.state = 'dispatched'; hist(t, `派给 ${a.name}`); saveProj(cfg, pj);
  const r = await deliverText(cfg, a, { file: t.orderFile, opt });
  if (r.route === 'cdp' && r.ok) { t.cdpBaseline = r.baseline; t.cdpBaseImgs = r.baseImgs; }
  if (r.blocked || (!r.ok && !r.manual && r.route !== 'cli')) { t.state = 'ordered'; hist(t, `没发出去：${r.blocked || r.error}`); }
  else if (r.manual) hist(t, '需要人工转交');
  else hist(t, `已发出（${r.route}${r.sec !== undefined ? '，' + r.sec + '秒，退出码 ' + r.code : ''}）`);
  // 命令行路线是同步的：跑完就能看状态文件
  if (r.route === 'cli') { const st = readStatus(path.join(P.outbox(cfg, a), t.id, STATUS_FILE)); if (st) { t.state = st.status === 'done' ? 'done' : 'blocked'; hist(t, `交卷：${st.status} ${st.note || ''}`); } else hist(t, '命令行跑完了但没写状态文件'); }
  saveProj(cfg, pj); logLine(cfg, `dispatch ${t.id}: ${JSON.stringify(r).slice(0, 300)}`);
  out(opt, { id: t.id, state: t.state, result: r }, () => `${t.id} → ${a.name}：${fmtSend(a, r)}\n当前状态：${t.state}`);
};
CMD.wait = async (cfg, { pos, opt }) => {
  const { pj, t } = findTask(cfg, pos[0]);
  const isReview = !!opt.review;
  const a = getAgent(cfg, isReview ? t.reviewer : t.to);
  if (isReview && !t.reviewer) throw new Error('这个任务还没派审查');
  const dir = isReview ? path.join(P.review(cfg, a), t.id) : path.join(P.outbox(cfg, a), t.id);
  const sf = path.join(dir, isReview ? REVIEW_FILE : STATUS_FILE);
  const timeout = Number(opt.timeout || cfg.defaults.timeoutSec); const t0 = Date.now();
  let st = readStatus(sf);
  if (!st && !a.canWriteFiles && a.cdp?.reply && (await resolveRoute(a, opt)) === 'cdp') {
    const r = await cdpCollect(a, Number(opt.port || a.cdp.port), isReview ? t.reviewBaseline : t.cdpBaseline, `${t.id}-DONE`, timeout, { baseImgs: isReview ? [] : (t.cdpBaseImgs || []), imagesDir: (!isReview && (opt.images || t.wantImages)) ? dir : null, stableRounds: a.cdp?.stableRounds, minImg: a.cdp?.minImg });
    if (r.ok) {
      fs.mkdirSync(dir, { recursive: true });
      const body = stripMarker(r.text, `${t.id}-DONE`);
      if (isReview) { const m = body.match(/\{[\s\S]*\}/); let j; try { j = JSON.parse(m[0]); } catch { j = { id: t.id, verdict: 'invalid', by: a.key, raw: body.slice(0, 2000) }; } writeJson(sf, j); }
      else if (/-\s*BLOCKED/.test(norm(r.text)) || /BLOCKED/.test(norm(body).slice(0, 80))) writeJson(sf, { id: t.id, status: 'blocked', by: a.key, files: [], note: body.slice(0, 300), collectedBy: 'ac' });
      else { fs.writeFileSync(path.join(dir, '成品.md'), body + '\n', 'utf8'); writeJson(sf, { id: t.id, status: 'done', by: a.key, files: listFiles(dir).filter((f) => f !== STATUS_FILE), note: `ac 从聊天回复里收回（${r.by}${r.images ? '，另拉回 ' + r.images + ' 张图' : ''}）`, collectedBy: 'ac' }); }
      st = readStatus(sf);
    }
  }
  while (!st && Date.now() - t0 < timeout * 1000) { await sleep(5000); st = readStatus(sf); }
  if (!st) { hist(t, `${isReview ? '审查' : '交卷'}等待超时`); saveProj(cfg, pj); return out(opt, { id: t.id, timeout: true }, () => `${t.id} 等了 ${timeout} 秒还没${isReview ? '审查结果' : '交卷'}（${sf}）。可以 ac shot ${a.key} 看一眼窗口。`); }
  if (isReview) { const v = st.verdict === 'pass' ? 'pass' : (st.verdict === 'fail' ? 'fail' : 'invalid'); t.state = v === 'invalid' ? 'reviewing' : v; t.lastReview = st; hist(t, `审查结果：${v}`); }
  else { t.state = st.status === 'done' ? 'done' : 'blocked'; hist(t, `交卷：${st.status} ${st.note || ''}`); }
  saveProj(cfg, pj);
  out(opt, { id: t.id, state: t.state, status: st }, () => `${t.id}：${t.state}\n${JSON.stringify(st, null, 1).slice(0, 1500)}`);
};
CMD.review = async (cfg, { pos, opt }) => {
  const { pj, t } = findTask(cfg, pos[0]); const w = getAgent(cfg, t.to); const r = getAgent(cfg, opt.by);
  if (r.key === w.key) throw new Error('交叉审查：审查员不能是作者本人');
  if (!['done', 'reviewing', 'pass', 'fail'].includes(t.state)) throw new Error(`${t.id} 现在是 ${t.state}，还没交卷，不能审`);
  const src = path.join(P.outbox(cfg, w), t.id); const rd = path.join(P.review(cfg, r), t.id);
  if (fs.existsSync(rd)) fs.renameSync(rd, `${rd}-旧${Date.now()}`);
  const pend = path.join(rd, '待审'); copyDir(src, pend);
  const rf = path.join(P.inbox(cfg, r), `${t.id}-审查.md`);
  fs.writeFileSync(rf, reviewText(cfg, r, t, pj, w), 'utf8');
  t.reviewer = r.key; t.reviewFile = rf; t.state = 'reviewing'; hist(t, `交给 ${r.name} 审查`); saveProj(cfg, pj);
  if (opt['no-send']) return out(opt, { reviewFile: rf }, () => `审查单已写：${rf}（没发送）`);
  const res = await deliverText(cfg, r, { file: rf, opt });
  if (res.route === 'cdp' && res.ok) t.reviewBaseline = res.baseline;
  if (res.route === 'cli') { const st = readStatus(path.join(rd, REVIEW_FILE)); if (st) { t.state = st.verdict === 'pass' ? 'pass' : (st.verdict === 'fail' ? 'fail' : 'reviewing'); t.lastReview = st; hist(t, `审查结果：${st.verdict}`); } else hist(t, '审查员跑完了但没写结果文件'); }
  else hist(t, `审查单已发（${res.route}）：${res.ok ? 'ok' : (res.blocked || res.error || res.note || '')}`);
  saveProj(cfg, pj);
  out(opt, { id: t.id, state: t.state, result: res }, () => `${t.id} 审查 → ${r.name}：${fmtSend(r, res)}\n当前状态：${t.state}`);
};
CMD.redo = (cfg, { pos, opt }) => {
  const { pj, t } = findTask(cfg, pos[0]); const a = getAgent(cfg, t.to);
  if (!['fail', 'blocked'].includes(t.state)) throw new Error(`${t.id} 现在是 ${t.state}，只有 fail/blocked 才能重做`);
  if ((t.attempt || 1) >= cfg.defaults.maxAttempts) throw new Error(`${t.id} 已经做了 ${t.attempt} 次（上限 ${cfg.defaults.maxAttempts}），该交给用户决定了`);
  const ob = path.join(P.outbox(cfg, a), t.id);
  if (fs.existsSync(ob)) fs.renameSync(ob, `${ob}-第${t.attempt}次`);
  const fails = (t.lastReview?.checks || []).filter((c) => !c.ok).map((c) => `- ${c.item}：${c.why}`).join('\n');
  t.feedback = fails || (t.state === 'blocked' ? '上次卡住了，原因见上次状态文件；这次换个做法。' : '审查没通过（没给具体条目），请对照验收标准逐条自查。');
  if (opt.note) t.feedback += `\n- 主调度补充：${textArg(opt.note)}`;
  t.attempt = (t.attempt || 1) + 1; t.state = 'ordered'; t.prevReviewer = t.reviewer; delete t.lastReview;
  fs.writeFileSync(t.orderFile, orderText(cfg, a, t, pj), 'utf8'); hist(t, `打回重做（第 ${t.attempt} 次）`);
  saveProj(cfg, pj);
  out(opt, { id: t.id, attempt: t.attempt }, () => `${t.id} 已重写任务单（第 ${t.attempt} 次），审查意见已写进去。下一步：ac dispatch ${t.id}`);
};
CMD.deliver = (cfg, { pos, opt }) => {
  const { pj, t } = findTask(cfg, pos[0]); const a = getAgent(cfg, t.to);
  if (t.state !== 'pass' && !opt.force) throw new Error(`${t.id} 还没通过审查（${t.state}），不能交付`);
  const dst = path.join(P.project(cfg, pj.project), '交付', t.id);
  copyDir(path.join(P.outbox(cfg, a), t.id), dst);
  t.state = 'delivered'; t.deliveredTo = dst; hist(t, `交付到 ${dst}`); saveProj(cfg, pj);
  out(opt, { id: t.id, dir: dst, files: listFiles(dst) }, () => `${t.id} 已交付：${dst}\n${listFiles(dst).map((f) => '  ' + f).join('\n')}`);
};
CMD.status = (cfg, { pos, opt }) => {
  refreshBoard(cfg);
  const pd = P.projects(cfg); const projs = pos[0] ? [safeName(pos[0])] : (fs.existsSync(pd) ? fs.readdirSync(pd) : []);
  const all = [];
  for (const p of projs) { const f = path.join(pd, p, 'tasks.json'); if (!fs.existsSync(f)) continue; const pj = readJson(f); for (const t of Object.values(pj.tasks)) all.push({ id: t.id, title: t.title, to: t.to, reviewer: t.reviewer || null, state: t.state, attempt: t.attempt, last: (t.history || []).slice(-1)[0] }); }
  out(opt, all, () => all.length ? all.map((t) => `${t.id}  ${t.state}  ${t.to}${t.reviewer ? '→审:' + t.reviewer : ''}  第${t.attempt}次  ${t.title || ''}\n    ${t.last || ''}`).join('\n') + `\n任务板：${P.board(cfg)}` : '还没有任务。');
};
// 接力：按任务板顺序 派活 → 等交卷 → 交叉审查 → 等结果 → pass 就交付 / fail 就打回重做，一个接一个，全程在各软件窗口里可见。
CMD.run = async (cfg, { pos, opt }) => {
  const proj = safeName(pos[0]); const log = [];
  const say = (m) => { log.push(`[${now().slice(11)}] ${m}`); if (!opt.json && !opt.quiet) console.log(log[log.length - 1]); logLine(cfg, `run ${proj}: ${m}`); };
  const q = { ...opt, quiet: true };
  const maxSteps = Number(opt['max-steps'] || 60); let steps = 0;
  const pickReviewer = (t) => {
    if (opt.reviewer) return getAgent(cfg, opt.reviewer).key;
    if (t.reviewer && t.reviewer !== t.to) return t.reviewer;
    const c = cfg.agents.find((a) => a.enabled !== false && a.key !== t.to && (a.roles || []).includes('reviewer') && a.route !== 'ssh' && a.route !== 'manual');
    if (!c) throw new Error(`${t.id} 找不到能当审查员的 AI（order 时加 --reviewer）`); return c.key;
  };
  while (steps++ < maxSteps) {
    const pj = loadProj(cfg, proj);
    const ids = Object.keys(pj.tasks).sort((x, y) => Number(x.split('-T').pop()) - Number(y.split('-T').pop()));
    const only = opt.task ? [opt.task] : ids;
    const t = only.map((i) => pj.tasks[i]).find((x) => x && !['delivered'].includes(x.state));
    if (!t) { say('全部任务都交付了。'); break; }
    try {
      if (t.state === 'ordered') { say(`${t.id} 派给 ${t.to}`); await CMD.dispatch(cfg, { pos: [t.id], opt: q }); const t2 = loadProj(cfg, proj).tasks[t.id]; if (t2.state === 'ordered') { say(`${t.id} 没发出去：${(t2.history || []).slice(-1)[0]}，停下等人处理`); break; } }
      else if (t.state === 'dispatched') { say(`${t.id} 等 ${t.to} 交卷…`); await CMD.wait(cfg, { pos: [t.id], opt: q }); const t2 = loadProj(cfg, proj).tasks[t.id]; if (t2.state === 'dispatched') { say(`${t.id} 等交卷超时，停下（可以 ac shot ${t.to} 看窗口）`); break; } }
      else if (t.state === 'done') { const r = pickReviewer(t); say(`${t.id} 交给 ${r} 审查`); await CMD.review(cfg, { pos: [t.id], opt: { ...q, by: r } }); }
      else if (t.state === 'reviewing') { say(`${t.id} 等 ${t.reviewer} 审查结果…`); await CMD.wait(cfg, { pos: [t.id], opt: { ...q, review: true } }); const t2 = loadProj(cfg, proj).tasks[t.id]; if (t2.state === 'reviewing') { say(`${t.id} 审查结果没等到/看不懂，停下`); break; } }
      else if (t.state === 'pass') { await CMD.deliver(cfg, { pos: [t.id], opt: q }); say(`${t.id} 通过并交付到 项目\\${proj}\\交付\\${t.id}`); }
      else if (t.state === 'fail') { if ((t.attempt || 1) >= cfg.defaults.maxAttempts) { say(`${t.id} 已经 ${t.attempt} 次没通过，停下交给用户决定`); break; } await CMD.redo(cfg, { pos: [t.id], opt: q }); say(`${t.id} 审查没过，带着意见打回重做`); }
      else if (t.state === 'blocked') { say(`${t.id} 执行员说卡住了：${(t.history || []).slice(-1)[0]}，停下`); break; }
      else { say(`${t.id} 状态 ${t.state} 不认识，停下`); break; }
    } catch (e) { say(`${t.id} 出错：${e.message}，停下`); break; }
    if (opt.once) break;
  }
  refreshBoard(cfg);
  if (opt.json && !opt.quiet) console.log(JSON.stringify({ project: proj, log }, null, 1));
};
CMD.chain = CMD.run;

CMD.enable = async (cfg, { pos, opt }) => {
  const a = getAgent(cfg, pos[0]); if (!a.exe) throw new Error(`${a.name} 没配 exe 路径（先 ac scan --detect --save）`);
  const port = Number(opt.port || a.cdp?.port); if (!port) throw new Error('没有端口');
  const dir = path.join(P.disp(cfg), '启动脚本'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `启动-${a.key}-调试口${port}.cmd`);
  const clear = (a.launchClearEnv || []).map((k) => `set "${k}="`).join('\r\n');
  fs.writeFileSync(f, `@echo off\r\nchcp 65001 >nul\r\nrem AI共同编译：带调试口 ${port} 启动「${a.name}」。调试口只监听本机 127.0.0.1。\r\n${clear ? clear + '\r\n' : ''}start "" "${a.exe}" --remote-debugging-port=${port}\r\n`, 'utf8');
  const res = { script: f, port, restarted: false };
  if (opt.restart) {
    if (!IS_WIN) throw new Error('只能在 Windows 上重启');
    let live = false; try { await cdpList(port); live = true; } catch {}
    if (live) { res.note = `调试口 ${port} 已经通了，不用重启`; return out(opt, res, () => res.note); }
    if ((cfg.doNotRestart || []).includes(a.key) && !opt.force) throw new Error(`${a.name} 在 doNotRestart 名单里（比如正被别的 AI 用着），不重启`);
    // 重启前检查：窗口里的输入框有没有字（可能是草稿）。读不到就截图留证、按 --force 才继续。
    const names = procNames(a);
    const chk = await runInDesktop(cfg, `${PS_WIN32}
$r=@{ ok=$true; running=$false; drafts=@(); readable=$false }
try { $p=Find-Win @(${names.map(psq).join(',')}); if($p){ $r.running=$true; $r.title=$p.MainWindowTitle
  $root=[Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
  $cond=New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Edit)
  $eds=$root.FindAll([Windows.Automation.TreeScope]::Descendants,$cond)
  foreach($e in $eds){ $vp=$null; if($e.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$vp)){ $r.readable=$true; $v=[string]$vp.Current.Value; if($v.Trim().Length -gt 0){ $r.drafts += $v.Trim().Length } } }
  Shot-Win $p.MainWindowHandle ${psq(path.join(P.logs(cfg), `重启前-${a.key}-${Date.now()}.jpg`))} | Out-Null } } catch { $r.error=$_.Exception.Message }
Save-Res $r`, 60);
    res.precheck = chk;
    if (chk.running && chk.drafts && chk.drafts.length && !opt.force) throw new Error(`${a.name} 窗口里有输入框不是空的（${chk.drafts.join(',')} 字），可能是没发的草稿，不重启`);
    if (chk.running && !chk.readable && !opt.force) throw new Error(`${a.name} 开着，但读不到它的输入框，没法确认有没有草稿/是不是正在干活。截图在 日志\\ 里；确认没问题后加 --force 重启`);
    const r = await runInDesktop(cfg, `${PS_WIN32}
$r=@{ok=$false}; try { foreach($n in @(${names.map(psq).join(',')})){ Get-Process -Name $n -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() } }; Start-Sleep 5; foreach($n in @(${names.map(psq).join(',')})){ Get-Process -Name $n -ErrorAction SilentlyContinue | Stop-Process -Force }; Start-Sleep 2; Start-Process -FilePath ${psq(f)}; $r.ok=$true } catch { $r.error=$_.Exception.Message }; Save-Res $r`, 60);
    res.restartResult = r;
    if (r.ok) { for (let i = 0; i < 60; i++) { await sleep(1000); try { await cdpList(port); res.restarted = true; break; } catch {} } }
    if (!res.restarted) res.note = '重开了，但 60 秒内调试口没通（这个软件可能不认 --remote-debugging-port 参数）';
  }
  out(opt, res, () => `已生成：${f}\n${res.restarted ? '已关掉并用调试口重开，调试口 ' + port + ' 通了。' : (res.note || '没有重启软件。要生效得关掉「' + a.name + '」再双击这个脚本打开（或 ac enable ' + a.key + ' --restart）。')}\n之后 route=window 会自动走调试口；ac probe ${a.key} 试一下。`);
};

// ---------------------------------------------------------------- 自测
CMD.selftest = async (cfg0, { opt }) => {
  const results = []; const ok = (name, cond, extra = '') => { results.push({ name, pass: !!cond, extra }); };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-selftest-'));
  const fakeWorker = path.join(tmp, 'fake-worker.mjs');
  fs.writeFileSync(fakeWorker, `import fs from 'node:fs'; import path from 'node:path';
const prompt = process.argv[process.argv.length-1]; const m = prompt.match(/照做：(.+)$/); const order = fs.readFileSync(m[1].trim(), 'utf8');
const mode = process.env.FAKE_MODE || 'good';
if (/^# 审查单/m.test(order)) { const id = order.match(/^# 审查单 (\\S+)/m)[1]; const out = order.match(/里写「(.+?)」/)[1];
  const v = mode === 'reject' ? 'fail' : 'pass'; fs.writeFileSync(path.join(path.dirname(order.match(/待审成品\\n- (.+)/)[1]), '..', '${REVIEW_FILE}'), JSON.stringify({id, verdict: v, by:'fake', checks:[{item:'有 hello', ok: v==='pass', why: v==='pass'?'看到了':'内容不对，要写“你好”'}]}));
  console.log(id + ' ' + v); process.exit(0); }
const id = order.match(/^# 任务单 (\\S+)/m)[1]; const dir = order.match(/新建文件夹「(.+?)」/)[1];
fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'hello.txt'), order.includes('上一次没通过') ? '你好（改过）' : 'hello');
fs.writeFileSync(path.join(dir, '${STATUS_FILE}'), JSON.stringify({id, status:'done', by:'fake', files:['hello.txt'], note:'fake ok'}));
console.log(id + ' 完成');`);
  const cfgFile = path.join(tmp, 'agents.json');
  writeJson(cfgFile, { root: path.join(tmp, 'AI共同编译 测试'), dispatcherDir: '00 总调度', node: process.execPath, defaults: { timeoutSec: 30, maxAttempts: 3 },
    agents: [
      { key: 'w1', name: '执行甲', folder: '01 执行甲', enabled: true, canWriteFiles: true, route: 'cli', cli: { kind: 'node', script: fakeWorker, args: [], env: {} } },
      { key: 'r1', name: '审查乙', folder: '02 审查乙', enabled: true, canWriteFiles: true, route: 'cli', cli: { kind: 'node', script: fakeWorker, args: [], env: { FAKE_MODE: 'reject' } } },
      { key: 'r2', name: '审查丙', folder: '03 审查丙', enabled: true, canWriteFiles: true, route: 'cli', cli: { kind: 'node', script: fakeWorker, args: [], env: {} } },
      { key: 'chat', name: '聊天丁', folder: '04 聊天丁', enabled: true, canWriteFiles: false, route: 'manual' },
      { key: 'off', name: '停用戊', folder: '05 停用戊', enabled: false, route: 'manual' }] });
  const cfg = loadConfig({ config: cfgFile, local: path.join(tmp, 'none.json') });
  const silent = { json: true, quiet: true };
  try {
    // 1 init
    CMD.init(cfg, { opt: silent });
    ok('init 建出全部文件夹', ['01 执行甲', '02 审查乙', '03 审查丙', '04 聊天丁'].every((f) => Object.values(SUB).every((s) => fs.existsSync(path.join(cfg.root, f, s)))) && fs.existsSync(path.join(cfg.root, '00 总调度', '项目')));
    ok('停用的 AI 不建文件夹', !fs.existsSync(path.join(cfg.root, '05 停用戊')));
    fs.writeFileSync(path.join(cfg.root, '01 执行甲', 'AGENTS.md'), '我自己改过');
    let cap = captureOut(() => CMD.init(cfg, { opt: { json: true } }));
    ok('init 重跑不覆盖已有文件', fs.readFileSync(path.join(cfg.root, '01 执行甲', 'AGENTS.md'), 'utf8') === '我自己改过' && JSON.parse(cap).created.length === 0);
    // 2 配置合并
    const merged = mergeConfig({ root: 'a', agents: [{ key: 'x', cli: { args: [1], env: { A: '1' } }, cdp: { port: 1 } }] }, { root: 'b', agents: [{ key: 'x', cdp: { port: 2 } }, { key: 'y' }] });
    ok('私人配置按 key 合并', merged.root === 'b' && merged.agents[0].cdp.port === 2 && merged.agents[0].cli.env.A === '1' && merged.agents[1].key === 'y');
    ok('环境变量展开', expandEnv('%AC_NOPE%x') === '%AC_NOPE%x' && expandEnv('%USERPROFILE%').length > 1);
    ok('别名查找', getAgent(cfg, '执行甲').key === 'w1');
    let threw = false; try { safeName('a b'); } catch { threw = true; } ok('项目名带空格被拒', threw);
    // 3 项目+任务单
    CMD.new(cfg, { pos: ['演示'], opt: { ...silent, goal: '测试全流程' } });
    CMD.order(cfg, { pos: ['演示'], opt: { ...silent, to: 'w1', title: '写 hello', do: '在发件箱写 hello.txt', accept: '有 hello.txt|内容是 hello' } });
    const t1 = loadProj(cfg, '演示').tasks['演示-T1'];
    const ord = fs.readFileSync(t1.orderFile, 'utf8');
    ok('任务单自带全部规矩', ['只做这一张任务单', '不许自己派子任务', '不许联网下载', '不许删除', '密码、Key', STATUS_FILE, path.join(cfg.root, '01 执行甲', '发件箱', '演示-T1'), '有 hello.txt', '演示-T1 完成'].every((k) => ord.includes(k)), '');
    ok('任务单不依赖 AGENTS.md', ord.includes('不需要去找别的规矩文件'));
    // 4 派活（命令行路线）
    await CMD.dispatch(cfg, { pos: ['演示-T1'], opt: silent });
    let pj = loadProj(cfg, '演示');
    ok('命令行派活 → 成品+状态文件 → done', pj.tasks['演示-T1'].state === 'done' && fs.existsSync(path.join(cfg.root, '01 执行甲', '发件箱', '演示-T1', 'hello.txt')));
    threw = false; try { await CMD.dispatch(cfg, { pos: ['演示-T1'], opt: silent }); } catch { threw = true; } ok('已交卷的任务不许重复派', threw);
    threw = false; try { await CMD.review(cfg, { pos: ['演示-T1'], opt: { ...silent, by: 'w1' } }); } catch { threw = true; } ok('审查员不能是作者', threw);
    // 5 审查 fail → 打回 → 重做 → 换人审 pass → 交付
    await CMD.review(cfg, { pos: ['演示-T1'], opt: { ...silent, by: 'r1' } });
    pj = loadProj(cfg, '演示');
    ok('审查员拿到待审副本', fs.existsSync(path.join(cfg.root, '02 审查乙', '审查', '演示-T1', '待审', 'hello.txt')));
    ok('审查 fail 被记录', pj.tasks['演示-T1'].state === 'fail');
    threw = false; try { CMD.deliver(cfg, { pos: ['演示-T1'], opt: silent }); } catch { threw = true; } ok('没 pass 不许交付', threw);
    CMD.redo(cfg, { pos: ['演示-T1'], opt: silent });
    const ord2 = fs.readFileSync(t1.orderFile, 'utf8');
    ok('打回的任务单带审查意见', ord2.includes('上一次没通过') && ord2.includes('要写“你好”') && ord2.includes('第 2 次'));
    ok('旧成品留档', fs.existsSync(path.join(cfg.root, '01 执行甲', '发件箱', '演示-T1-第1次', 'hello.txt')));
    await CMD.dispatch(cfg, { pos: ['演示-T1'], opt: silent });
    await CMD.review(cfg, { pos: ['演示-T1'], opt: { ...silent, by: 'r2' } });
    pj = loadProj(cfg, '演示');
    ok('重做后换人审 pass', pj.tasks['演示-T1'].state === 'pass');
    CMD.deliver(cfg, { pos: ['演示-T1'], opt: silent });
    const dl = path.join(cfg.root, '00 总调度', '项目', '演示', '交付', '演示-T1', 'hello.txt');
    ok('交付到项目交付文件夹', fs.existsSync(dl) && fs.readFileSync(dl, 'utf8').includes('改过'));
    ok('任务板刷新', fs.readFileSync(P.board(cfg), 'utf8').includes('演示-T1') && fs.readFileSync(P.board(cfg), 'utf8').includes('delivered'));
    // 6 次数上限
    CMD.order(cfg, { pos: ['演示'], opt: { ...silent, to: 'w1', title: 'x', do: 'x', accept: 'x' } });
    pj = loadProj(cfg, '演示'); pj.tasks['演示-T2'].state = 'fail'; pj.tasks['演示-T2'].attempt = 3; saveProj(cfg, pj);
    threw = false; try { CMD.redo(cfg, { pos: ['演示-T2'], opt: silent }); } catch { threw = true; } ok('超过次数上限不再打回', threw);
    // 7 聊天型 AI 的任务单 + 手动路线
    CMD.order(cfg, { pos: ['演示'], opt: { ...silent, to: 'chat', title: '写标题', do: '写 3 个标题', accept: '3 个' } });
    const t3 = loadProj(cfg, '演示').tasks['演示-T3']; const ord3 = fs.readFileSync(t3.orderFile, 'utf8');
    ok('聊天型 AI 的任务单要求回复里交成品+结束标记', ord3.includes('演示-T3-DONE') && !ord3.includes(STATUS_FILE));
    cap = captureOut(() => CMD.dispatch(cfg, { pos: ['演示-T3'], opt: { json: true } }));
    ok('没有连接口的 AI 返回人工转交说明', (await cap).includes('manual'));
    // 8 状态文件容错
    const bad = path.join(tmp, 'bad.json'); fs.writeFileSync(bad, '好的 {"status":"done","id":"x"} 完成'); ok('状态文件夹带杂字也能解析', readStatus(bad).status === 'done');
    fs.writeFileSync(bad, '乱写的'); ok('坏状态文件标为 invalid', readStatus(bad).status === 'invalid');
    // 9 批处理参数安全
    threw = false; try { await cliRun(cfg, { name: 'x', cli: { kind: 'cmd', cmd: 'x' } }, '带"引号', tmp, 5); } catch { threw = true; } ok('批处理提示词里的危险符号被拒', threw);
    // 10 接力 run：成功一条 + 一直被打回一条
    CMD.new(cfg, { pos: ['接力'], opt: { ...silent, goal: '接力' } });
    CMD.order(cfg, { pos: ['接力'], opt: { ...silent, to: 'w1', reviewer: 'r2', title: 'A', do: '写 hello', accept: '有 hello' } });
    CMD.order(cfg, { pos: ['接力'], opt: { ...silent, to: 'w1', reviewer: 'r1', title: 'B', do: '写 hello', accept: '有 hello' } });
    await CMD.run(cfg, { pos: ['接力'], opt: silent });
    pj = loadProj(cfg, '接力');
    ok('接力：第一条 派活→交卷→审查→交付 全自动', pj.tasks['接力-T1'].state === 'delivered');
    ok('接力：一直不过的那条打回到上限后停下', pj.tasks['接力-T2'].state === 'fail' && pj.tasks['接力-T2'].attempt === 3);
    threw = false; try { CMD.order(cfg, { pos: ['接力'], opt: { ...silent, to: 'w1', reviewer: 'w1', title: 'x', do: 'x', accept: 'x' } }); } catch { threw = true; } ok('order 时审查员=作者被拒', threw);
    process.env.AC_SELF = 'w1'; threw = false; try { await deliverText(cfg, getAgent(cfg, 'w1'), { text: 'x', opt: {} }); } catch (e) { threw = /主调度自己/.test(e.message); } delete process.env.AC_SELF; ok('不许往主调度自己的窗口里发', threw);
    // 11 CDP 端到端（可选）
    if (opt.chrome) for (const r of await cdpSelftest(opt.chrome, tmp)) results.push(r);
    else results.push({ name: 'CDP 端到端（没给 --chrome，跳过）', pass: true, extra: 'skipped' });
  } catch (e) { results.push({ name: '自测中途出错', pass: false, extra: e.stack }); }
  const fail = results.filter((r) => !r.pass);
  if (!opt.keep) try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  if (opt.quiet) return results;
  out(opt, { pass: results.length - fail.length, fail: fail.length, results }, () => results.map((r) => `${r.pass ? '通过' : '失败'}  ${r.name}${r.extra && r.extra !== 'skipped' ? '  ' + r.extra : ''}`).join('\n') + `\n合计：${results.length - fail.length}/${results.length} 通过`);
  if (fail.length) process.exitCode = 1;
};
async function cdpSelftest(chrome, tmp) {
  const res = []; const ok = (name, c, extra = '') => res.push({ name, pass: !!c, extra });
  const page = path.join(tmp, 'testpage.html');
  fs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><title>AC测试页</title><body>
<div id="list"></div><div style="display:flex;gap:8px;width:600px"><div id="ed" contenteditable="true" style="flex:1;min-height:40px;border:1px solid #888"></div><button id="send" onclick="go()" style="width:40px;height:40px">发</button></div>
<script>
function go(){ const t=document.getElementById('ed').innerText.trim(); if(!t) return; const u=document.createElement('div'); u.className='me'; u.textContent=t; list.appendChild(u); document.getElementById('ed').innerHTML='';
  const id=(t.match(/(\\S+-T\\d+)/)||[])[1]||'X'; setTimeout(()=>{ const r=document.createElement('div'); r.className='reply'; r.textContent='收到：'+t.slice(0,20)+'\\n成品第一行\\n'+id+'-DONE'; if(t.includes('出图')){ const cv=document.createElement('canvas'); cv.width=600; cv.height=600; cv.getContext('2d').fillRect(0,0,600,600); const im=new Image(); im.src=cv.toDataURL('image/png'); r.appendChild(im); } list.appendChild(r); }, 1500); }
document.getElementById('ed').addEventListener('keydown', e=>{ if(e.key==='Enter'&&!e.shiftKey){ e.preventDefault(); go(); } });
</script>`);
  const port = 9599;
  const prof = path.join(tmp, 'chrome-prof');
  const ch = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, 'file://' + page], { stdio: 'ignore' });
  ch.on('error', (e) => res.push({ name: '启动浏览器', pass: false, extra: e.message }));
  try {
    let up = false; for (let i = 0; i < 40 && !up; i++) { await sleep(250); try { await cdpList(port); up = true; } catch {} }
    ok('无头浏览器调试口起来了', up); if (!up) return res;
    const a = { key: 'tp', name: '测试页', cdp: { port, input: ['#ed'], sendButton: '#send', reply: '.reply' } };
    let pr = await cdpProbe(a, port); ok('probe 找到输入框且无草稿', pr.hasInput && pr.draftLen === 0, JSON.stringify(pr));
    // 草稿拦截
    { const { c } = await cdpOpen(a, port); await c.eval(`document.getElementById('ed').innerText='他没发的草稿'`); c.close(); }
    let r = await cdpSend(a, port, '不应该发出去');
    ok('有草稿时拦下不发', r.blocked && !r.sent);
    { const { c } = await cdpOpen(a, port); const t = await c.eval(`document.getElementById('ed').innerText`); ok('草稿原样保留', t === '他没发的草稿'); await c.eval(`document.getElementById('ed').innerHTML=''`); c.close(); }
    // 汉字发送（按钮）
    r = await cdpSend(a, port, '请完整读取任务单 演示-T9，汉字测试：你好世界！');
    ok('汉字打进去并点发送，输入框清空', r.ok && r.sent === true && r.via === 'button', JSON.stringify({ ok: r.ok, via: r.via, typedLen: r.typedLen }));
    { const { c } = await cdpOpen(a, port); const t = await c.eval(`document.querySelector('.me').textContent`); ok('发出去的内容和原文一致', t.includes('汉字测试：你好世界！')); c.close(); }
    const col = await cdpCollect(a, port, r.baseline, '演示-T9-DONE', 20); ok('从回复里收回成品（结束标记）', col.ok && col.text.includes('成品第一行'), col.error || '');
    // 出图 + 拉图
    r = await cdpSend(a, port, '请出图 演示-T8');
    const imgDir = path.join(tmp, 'imgs'); const col2 = await cdpCollect(a, port, r.baseline, null, 30, { baseImgs: r.baseImgs, imagesDir: imgDir, pollMs: 1000, stableRounds: 2 });
    ok('回复里的新图片被拉回存盘', col2.ok && fs.existsSync(path.join(imgDir, '图1.png')), JSON.stringify({ ok: col2.ok, images: col2.images }));
    // 几何定位发送按钮（没配 sendButton 选择器）
    const a4 = { ...a, cdp: { port, input: ['#ed'], reply: '.reply' } };
    r = await cdpSend(a4, port, '第三条，按位置找发送按钮'); ok('没配发送按钮选择器时按位置找到按钮', r.ok && r.via === 'button-geom', JSON.stringify({ ok: r.ok, via: r.via, error: r.error }));
    // 回车发送
    const a2 = { ...a, cdp: { ...a.cdp, sendButton: null } };
    r = await cdpSend(a2, port, '第二条，用回车发'); ok('没有发送按钮时用回车发送', r.ok && r.via === 'enter', JSON.stringify({ ok: r.ok, via: r.via }));
    // textarea 页面
    { const { c } = await cdpOpen(a, port); await c.eval(`document.body.insertAdjacentHTML('beforeend','<textarea id=ta></textarea>'); document.getElementById('ta').addEventListener('keydown',e=>{ if(e.key==='Enter'){ e.preventDefault(); window.__got=e.target.value; e.target.value=''; } }); 1`); c.close(); }
    const a3 = { ...a, cdp: { port, input: ['#ta'], sendButton: null } };
    r = await cdpSend(a3, port, 'textarea 里的汉字'); { const { c } = await cdpOpen(a3, port); const got = await c.eval('window.__got'); ok('textarea 输入框也能发', r.ok && got === 'textarea 里的汉字', got); c.close(); }
  } catch (e) { ok('CDP 端到端出错', false, e.stack); }
  finally { try { ch.kill('SIGKILL'); } catch {} }
  return res;
}

// ---------------------------------------------------------------- 输出
function out(opt, data, human) {
  if (opt.quiet) return;
  if (opt.json) console.log(JSON.stringify(data, null, 1)); else console.log(human());
}
function captureOut(fn) {
  const orig = console.log; let buf = '';
  console.log = (...a) => { buf += a.join(' ') + '\n'; };
  try { const r = fn(); if (r && r.then) return r.then(() => { console.log = orig; return buf; }, (e) => { console.log = orig; throw e; }); console.log = orig; return buf; }
  catch (e) { console.log = orig; throw e; }
}

// ---------------------------------------------------------------- main
// 远程调用时参数里的引号/空格经过 PowerShell→原生程序 会被拆坏：可以把参数数组 JSON 后 base64 放进环境变量 AC_ARGV_B64
const ARGV = process.env.AC_ARGV_B64 ? JSON.parse(Buffer.from(process.env.AC_ARGV_B64, 'base64').toString('utf8')) : process.argv.slice(2);
const { pos, opt } = parseArgs(ARGV);
const cmd = pos.shift() || 'help';
if (!CMD[cmd]) { console.error(`没有这个命令：${cmd}`); CMD.help(); process.exit(2); }
if (cmd === 'help') { CMD.help(); }
else {
  try {
    const cfg = cmd === 'selftest' ? null : loadConfig(opt);
    await CMD[cmd](cfg, { pos, opt });
  } catch (e) { console.error('出错：' + e.message); process.exitCode = 1; }
}
