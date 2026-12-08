<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/main/docs/assets/readme/logo-zh-dark.svg">
    <img src="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/main/docs/assets/readme/logo-zh.svg" alt="dsh-leader-agent：Leader 节点扇出三条并行执行轨" width="460">
  </picture>
</p>

<p align="center">
  <a href="README_EN.md">English</a> | <strong>简体中文</strong> | <a href="https://fengshenx.github.io/dsh-leader-agent/">官网</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-leader-agent"><img alt="npm 版本" src="https://img.shields.io/npm/v/dsh-leader-agent?style=flat-square&color=4b6fff"></a>
  <a href="https://github.com/fengshenx/dsh-leader-agent/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/fengshenx/dsh-leader-agent/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-263146?style=flat-square"></a>
  <img alt="dsh 版本要求" src="https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.2-4b6fff?style=flat-square">
  <img alt="状态" src="https://img.shields.io/badge/status-developer%20preview-7da1de?style=flat-square">
  <a href="https://www.npmjs.com/package/dsh-leader-agent"><img alt="npm 月下载量" src="https://img.shields.io/npm/dm/dsh-leader-agent?style=flat-square&color=4b6fff"></a>
  <a href="https://github.com/fengshenx/dsh-leader-agent/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/fengshenx/dsh-leader-agent?style=flat-square&color=4b6fff"></a>
</p>

# dsh-leader-agent

**一个 Leader 帮你并行推进 10 个 feature：拆卡、派工、盯完成、收产物、组织 Review。**
DeepSeek Harness（dsh）的 leader / 执行者编排插件：项目树 + 交付看板 + 常驻 worker 会话。

<p align="center">
  <a href="#安装"><b>安装</b></a> &nbsp;·&nbsp;
  <a href="#三分钟开始"><b>三分钟开始</b></a> &nbsp;·&nbsp;
  <a href="#它替你做什么">它替你做什么</a> &nbsp;·&nbsp;
  <a href="#它是怎么跑的">它是怎么跑的</a> &nbsp;·&nbsp;
  <a href="#常见问题">常见问题</a> &nbsp;·&nbsp;
  <a href="#文档">文档</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/3f4723570d21d1c058826a815b940aa759830fbe/docs/assets/readme/board-zh.png" alt="交付看板上 10 张卡：#1 到 #10 每张挂开发与审核两个执行者" width="1200">
  <br>
  <sub>真实宿主 + 本地 mock 采集：一个 Leader、一块看板、10 个并行任务</sub>
</p>

## 它替你做什么

| | | |
|---|---|---|
| **并行 10 个 feature** 一人一个 worktree，互不覆盖；Leader 拆卡派工，不用逐个陪跑 | **看得见谁在干活** 项目看板，执行者信号；可拆子任务，子卡完成才验收 | **随时接管** 点槽位直接钻进那个 worker 的会话，看它做到哪、卡在哪 |
| **按任务挑模型** 重活用强模型、查证用快模型；派工前用 `list_worker_models` 查可选 route | **多项目并行** 一个项目一个 Leader，各带自己的 worker；删项目只删记录，保留文件与会话 | **异常会浮出来** 超过 15 分钟没有回报会触发「【后台巡查】」提醒，附挂着的卡与最后回报 |

看板有两种呈现：**工作列表**（上图，默认）一卡一件事，槽位 chip 标出执行者；**炫酷线路图**把同一块看板画成主干与支线，执行中的支线跑光点。在 **设置 → Leader Agent → 任务看板** 切换，选择只存本实例。

## 安装

### Web 版

Web 版，profile 必须用 `web`：

```sh
dsh plugin --profile web add dsh-leader-agent
dsh web
```

需要 dsh `>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0`。指定版本、卸载、开发安装与无 profile 试跑见[开发](docs/development.md)。

### 桌面版安装（独立 profile）

桌面版用 `$DSH_HOME/profiles/desktop`，与 `web` 互不相通：插件要在对应 profile 里分别安装，装好后两侧功能一致（含看板与项目树）；会话、项目与卡片数据共享。

**图形界面安装**：左侧 SidePanel 打开「插件」，点右上角「添加插件」，在包名框填 `dsh-leader-agent` 后点「安装」：

<img src="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/main/docs/assets/readme/desktop-add-plugin.png" alt="Add plugin 向导：输入 dsh-leader-agent" width="880">

**命令行安装**：系统 `dsh` 拒绝管理 desktop profile，要用桌面安装自带的 CLI，并先完全退出应用（关窗口只是隐藏）：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add dsh-leader-agent
```

Windows / Linux 换成安装目录里对应的 `runtime/cli/bin/dsh`；`DSH_HOME` 要用绝对路径或 `~/` 写法。应用只在启动时读 profile，同一时刻只能挂一个版本。`npm run desktop` 用隔离的 dev 根，`npm run desktop:prod` 用正式数据的影子根，都不动线上 profile。

## 三分钟开始

1. **加项目**：左栏「项目」点「加项目」，选一个目录。项目当场建好并绑定一个 Leader，项目行就是入口。
2. **让 Leader 讲方法**：新会话还没有消息时，输入框上方有一张引导卡；点「了解怎么用」，或直接问「这个项目该怎么设置」。
3. **按它的引导走**：它会读当前目录与 `AGENTS.md`，需要时用 `init-leader-agent` 写 `LEADER.md` / `SLOTS.md`，再带你建卡与派工。
4. **给它一个目标**：说「这周把这十件事并行做完」。它拆卡、派工、盯完成，完成后回到看板告诉你哪张能验收。
5. **定制流程**：`LEADER.md` 写 Leader 的 prompt 与编排规则，`SLOTS.md` 按角色给 worker 写；改文件即改行为，下一次请求生效。

一个人一个 worktree 是本仓的约定（不是 bundle 的硬性要求），建好 worktree 后还要独立实例与数据根，见[开发](docs/development.md)与[项目归属](docs/architecture.md#项目与会话归属)。

## 它是怎么跑的

```text
你 ──────▶ Leader（leader 会话，项目的唯一指挥）
             │  create_card     记下要做什么、验收是什么
             │  spawn_worker    建 worker 会话，立即返回
             │  message_worker  投第一条消息——开工的是它
             ▼
      worker ─ worker ─ worker        各自在自己的项目目录里后台并行
             │                        （一人一个 worktree 是项目约定）
             │  turn 结束由机制侧结算（worker 不用调工具交作业）
             ▼
      Leader 被唤醒 ──▶ 看板信号灯更新 ──▶ 你打开任一 worker 接着聊
```

这些行为由机制保证，不靠提示词：**身份决定工具面**（Leader 拿得到 `spawn_worker`，worker 拿不到，创建会话时由宿主裁剪）；**完成由机制结算并自动唤醒** Leader，不轮询；**worker 是常驻根会话**，进程重启后能冷恢复。

代价写在[已知限制](docs/limitations.md)：后台编排要长驻宿主（headless 收不到回报）；Leader 能纠偏、**不能中止** worker，真卡死只能人进它的会话；回报依赖轮次正常结束；客户端与宿主版本耦合。

## 设计取舍

- **routing 层用完整大模型**：掌握全局信息，能把多个 PR 串起来思考。
- **Card 是任务描述**：可用于非编码场景，也能和各种 Skill 集成。
- **Worker 之间绝不通信**：工具面无互通；当前 Agent 强指令遵循，Agent 间对话噪音会带偏整段。

## 常见问题

<details>
<summary><b>它和 DeepSeek 的 Super-agent 研究原型是一回事吗？</b></summary>

不是。[Super-agent](https://github.com/deepseek-ai/dsh-superagent-prototype) 是 DeepSeek Harness 团队的研究原型，盯一个仓库、按事件起会话，**不是 DeepSeek 官方产品**。本插件做的是另一件事：一个 Leader、一块看板、一个人并行推进多个 feature。两者可以装在各自 profile 里并存，本仓没有做联合验证。

</details>

<details>
<summary><b>和直接开一个会话慢慢聊比，多了什么？</b></summary>

普通会话是完整的 dsh Agent 会话：能跑工具、改文件、做开发。它缺的是编排层：**卡**记任务事实与验收标准；**常驻 worker** 能同时跑并随时接管；**自动回报**在 turn 结束时把结果送回 Leader；**看板**给项目级全局视图。一次性的小问题直接开会话更省事。

</details>

<details>
<summary><b>worker 卡住或跑飞了，我能做什么？</b></summary>

能纠偏，**不能中止**：宿主的 subagent 工具对 worker 无效，`interrupt_agent` 还会返回假成功。真卡死只能请人进它的会话处理。`read_worker_session` 只读回放它做过什么，不唤醒它；超过 15 分钟没有回报会触发巡查提醒。

</details>

<details>
<summary><b>它会动我的仓库、会话或宿主吗？</b></summary>

使用 worktree 时由执行者按项目约定在项目目录里建，bundle 本身不创建 worktree；不改宿主仓库、不 import 宿主内部包。卡片、项目与槽位落在 `~/.dsh/dsh-leader-agent/` 的独立存储域，不新增宿主的 session event 类型。客户端产物与宿主版本耦合，升级 dsh 时先看[已知限制](docs/limitations.md)。

</details>

<details>
<summary><b>需要什么版本的 dsh？headless / SDK 能用吗？</b></summary>

dsh `>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0`。后台编排要有长驻宿主接收回报，**web / desktop / sdk 可以，headless 不行**——它是一次性 CLI，进程退出就没人接回报了。

</details>

<details>
<summary><b>能和 Antumi、TaroBird 这类多 Agent 工作台一起用吗？</b></summary>

它们是托管多种 Agent CLI 的工作台，把 dsh 当引擎跑；本插件是 dsh **内部**的编排层，要装进那个 dsh 环境才生效。两边定位不同，可以各用各的；同一个环境里叠装本仓没有验证过，装之前先备份 profile。

</details>

## 常规用法

- **给文档**：先把需求聊清、写成文档，交给 Leader；它按 `LEADER.md` 的约定拆卡、派工，推进开发 / Review / 修 Bug，需要决策时由你拍板。
- **给 PR**：自己先在普通会话里边聊边开发，完成后提 PR，交给 Leader 接手 Review / 修 Bug。
- **问状态**：随时问它「汇报当前状态。哪个 PR 可以合并，哪些事情需要我决策」，它会按卡片、交付物与 CI 给出可行动的结论。

## 开发

```sh
npm run worktree:spawn <任务名>   # 建 worktree + feature 分支
cd .worktrees/<任务名> && npm run dev
npm run check                     # 全量门禁
npm run e2e                       # 浏览器 e2e（真实宿主 + 本地 mock）
```

数据根、实例覆盖项、构建契约与测试口径见[开发](docs/development.md)；常用命令与仓库纪律见 [AGENTS.md](AGENTS.md)。

## 贡献与交流

改代码前先读 [AGENTS.md](AGENTS.md)：worktree 纪律、验证要求与文档机制都在那里。最短路径是 `npm install` → `npm run check` → 开 PR；提交信息用中文，非平凡改动同 PR 带 `.agents/notes/` 决策笔记。

欢迎本插件用户，以及对前沿 Agent 开发、多 Agent 编排感兴趣的朋友入群讨论：

<p align="center">
  <img src="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/94b3780161cdb311dc1a768af41b5913e5bdb770/docs/assets/readme/wechat-group.jpg" alt="dsh-leader-agent 微信群二维码" width="320">
</p>

二维码 7 天内有效，过期后会更新。

## 文档

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | 仓库铁律与按任务查阅入口 |
| [docs/getting-started.md](docs/getting-started.md) | 上手路线：使用前提、加项目与 Leader、两份项目文件、一张卡从创建到下钻 |
| [docs/usage.md](docs/usage.md) | 使用手册：项目、派工、卡片、看板、槽位与手册 |
| [docs/architecture.md](docs/architecture.md) | 分层、运行时模型、数据流、持久化布局、宿主契约落点 |
| [docs/limitations.md](docs/limitations.md) | 已知限制清单 |
| [docs/development.md](docs/development.md) | 开发环境、实例、构建契约与测试口径 |
| [docs/capability-gaps.md](docs/capability-gaps.md) | 宿主能力边界的实测依据（改宿主侧前先读） |
| [docs/e2e-testing.md](docs/e2e-testing.md) | 浏览器 e2e 车道与人工取证规范 |
| [growing/](growing/) | 增长资产索引：案例、文案、源文件；媒体在 OSS |
| [.agents/notes/](.agents/notes/) | 非平凡改动的决策记忆 |
| [.agents/skills/leader-mode/](.agents/skills/leader-mode/) | 协议层：派工、接力、事件调度、卡片维护、验收裁决 |

## 致谢

本方案在设计时参考过 **Cursor 的 Project 实现**与 **PStack 的编排机制**：把项目当成一等实体、按项目聚合会话与交付物，以及「leader 派工 / 执行者回报 / 交付看板」这条主线。

会话标签栏参考了 [dsh-session-tabs](https://github.com/QIN-SMART/dsh-session-tabs)（MIT）的主面板定位与标签持久化实现；完整第三方清单见 [THIRD_PARTY_LICENSE](THIRD_PARTY_LICENSE)。

也感谢 **DeepSeek Harness 团队**：宿主的插件契约，以及 worktree 并发、Agent Note、AGENTS.md 渐进式披露、文档防腐化这套工程实践，是本仓直接对照的来源。

## 许可证

[MIT](LICENSE)

第三方许可：[THIRD_PARTY_LICENSE](THIRD_PARTY_LICENSE)。
