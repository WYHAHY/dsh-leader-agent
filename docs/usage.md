# 使用手册

按操作查：先加项目，再让 Leader 派工，用卡片跟踪，看板上验收。安装与第一条完整路径见 README 与[上手](getting-started.md)；做不到的事见[已知限制](limitations.md)。

## 加项目

左栏「项目」点「加项目」选目录，项目当场建好并绑 Leader；点项目行即打开，不在项目树下单独占一行。

- browse 宿主（SSH / 无 display 的 Linux）：加项目走应用内目录浏览（可上一级、新建文件夹），选中即建成。
- 点标题「项目」收起 / 展开；新建时自动展开。
- 改名：行尾「更多」→ 重命名；目录名不合法时退回输入框；同名目录依次 `repo`、`repo-2`。
- 改图标：行尾「更多」→ 更改图标；内置图标或任意 emoji。
- 删除：二次确认，只删记录；文件夹、会话、工作区保留。
- 排序：拖动项目行。
- 目录被删或移走时，打开会先提示。

空 Leader 的输入框上方有引导条：了解用法或初始化 `LEADER.md` / `SLOTS.md`。

## 派工

分两步：

1. `spawn_worker({ name })` 建一个常驻 worker 会话并立即返回会话 id，但 worker **还没开工**。`name` 同时是会话标题；可带 `cardId` + `slot` 绑卡片槽位，也可带 `model` / `effort`（见[给 worker 选模型](#给-worker-选模型)）；绑卡自动注入卡片事实。
2. `message_worker({ sessionId, message })` 投第一条消息，worker 才开始跑；之后再用就是续聊。worker 忙时消息插进当前轮次的下一步，空闲时立即开工。

worker 是普通会话，在项目树下有自己的行，可直接打开输入；每跑完一轮 Leader 会收到回报气泡（产物摘要或失败原因），不用轮询，worker 也不用调工具交作业。

卡必须是**本项目**的、`active` 才能绑；跨项目/已关闭被拒。

### 给 worker 选模型

不指定时用 Leader 当前模型；有三个来源，优先级从高到低：

1. **派工参数**：`spawn_worker` 的 `model` / `effort`。`model` 写 `provider/model`；只写模型 id 时沿用 Leader 的 provider（id 自带斜杠时写全 route）。只给 `effort` 会套在最终模型上，显式换模型没给 `effort` 用新模型默认。
2. **槽位默认**：`SLOTS.md` 顶部 frontmatter 的 `slots.<槽位名>` 下写 `model` / `effort`，只影响之后新派或承接新角色的 worker。
3. **Leader 当前模型**：前两者都没有时回落。

派工前用 `list_worker_models` 查 route：不传参列 provider，给 `provider` 列 model，再给 `model` 列 reasoning effort（查 effort 必须同时给 `provider`）。列表可见不等于可调用，预检失败会拒绝派工。

worker 已在跑时，`message_worker` 也能带 `model` / `effort`；裸模型 id 沿用 worker 当前 provider，换角色时按新槽位默认重选。同卡同槽续聊保持当前模型；读不到 route 时拒绝换模型，需要重新派工并指定 `model`。

### worker 名册与标签

`list_workers` ≤50 条，活跃序，支持 `tag`/`tagPrefix`/`sessionId` 与 `sort=registered` + `cursor` 翻页。关卡写≤3 张卡标签（预算不足更少；`card#42:dev 登录页`，标题 30 字截断），`card#` 不能手写。新工作默认新建，续跑才唤醒；cold 超 24h 优先新建。

## 看 worker 在做什么

- **回报气泡**：出现在 Leader 会话里，点 worker 名字跳到它的会话。
- **`read_worker_session({ sessionId, turns })`**：只读，不唤醒 worker，看它这一轮的任务、正文、工具调用与失败原因。`turns` 默认 2、最多 20，`offset` 往前翻页。
- **`list_workers(...)`**：盘点 worker 的 id、模型、在跑/冷、标签与挂卡；只读；limit 1–50。
- **`update_worker`**：名字会 trim、内部连续空白（含 NBSP/全角空格）折叠成单空格、上限 40 字形簇；增删标签；`card#` 关卡写；超预算报错保留原值。
- **巡查**：Leader 发起的一轮超过 **15 分钟**没有回报，会收到带「【后台巡查】」前缀的提醒，附 worker 名字、挂着的卡与回看建议。它只是提醒，不是失败；本插件没有中止手段。

长时间没动静时，先 `read_worker_session`，再决定继续等、用 `message_worker` 纠偏，或请人打开那个会话处理。

## 卡片

卡片记录任务事实，按项目归属，编号全局递增、不复用。

- `create_card`：建卡，`title` 必填，`spec` 写目标、范围与验收。`parentId` 可传父卡 id 或同项目编号 `#126`/`126` 建一层子任务；父卡可绑 worker，子卡全 done 才完成。仅 Leader 能建。
- `update_card`：改卡；改内容带 `expectedRevision` 防并发覆盖。`parentId` 三态：传父卡 id 或同项目编号 `#126`/`126` 挂子任务、传 `null` 解除、省略不动。worker 只能改自己挂着的卡的 `links`；其余字段与父子关系归 Leader。
- `list_cards`：查卡，默认只列本项目 `active` 卡，一页 20 张；传 `cardId` 读单卡，`scope=all` 跨项目。只有 Leader 能列。
- `read_card`：worker 找回自己任务的入口；不传 id 时读唯一绑定的卡。

链接只挂交付物入口（PR / Issue / 文档 / 成片），不挂评论锚点；`links` 整体替换、`addLinks` 增量追加，两者互斥。每条链接要有 `label`；`url` 给了就必须是 http(s) 地址。

卡标 `done` 或归档会释放槽位，worker 才能接下一张；挂着未完成卡的 worker 不能接别的活。`kind` 是卡面头部的分类短标签。

## 看板

右栏「看板」Tab，**只对项目会话展示**：按当前会话所属项目拉卡。Leader 建卡后自动打开或聚焦。

- 卡面：编号 / 分类、标题、信号灯、链接与会话入口；父卡的子卡嵌在容器内，可收起展开。点卡面开详情。
- 详情：说明与链接可编辑；页脚可删除卡片（二次确认、硬删、编号不复用）。点链接新标签打开，点会话入口进对应会话。
- 信号灯：等你输入 / 需注意 / 执行中 / 未读 / 空闲 / 待验收 / 状态未知 / 无信号。
- 模式：设置 → Leader Agent → 任务看板，选「工作模式」或「炫酷模式」。炫酷是演示用的线路图。
- 子卡全 `done`、父卡无待处理信号时显示待验收，不自动完成；done 区的父卡默认收起，展开看子卡。已归档的卡不在看板渲染。

## 项目管理

左栏项目区块：

- 点项目行打开 Leader；点行首图标展开 / 收起会话（worker 与退役 Leader）。
- 会话行默认 5 条，「展开其余」加一页；运行中与完成未读不会把列表撑开，绿点可能折起，只有当前会话保证可见。
- 按最近使用倒序。
- 悬停行尾可归档，归档会摘掉卡上的槽位绑定；会话正在跑时先问「停止并归档」。
- worker 标签可切换；× 只关标签。
- 换 Leader：原会话退役；原班 worker 与未投递回报改投新 Leader。
- Leader 会话不显示「已编辑 N 个文件」汇总。

## 项目提示词

在项目目录写两份文件。它们只贡献提示词，不授予工具权限；改文件在下一个模型请求生效。

- `LEADER.md`：Leader 怎么指挥——职责、拆卡粒度、派工要求、验收口径。Leader 会话每轮自动注入，不需要绑定。
- `SLOTS.md`：按 `## <槽位名>` 分节写角色方法与人设；卡片 `slots` 把槽位绑到会话，被绑 worker 每轮注入对应正文。顶部 frontmatter 可声明显示名 `label` 与默认 `model` / `effort`。

槽位名用小写字母、数字、下划线、连字符，最长 32 字符；没写 `SLOTS.md` 时回落内置 `dev` / `review`（正文为空）。示例见[上手](getting-started.md#三两份文件leader-的人设worker-的工作方法)。

`COORDINATOR.md` 只是给旧工具找 `LEADER.md` 的兼容入口，不参与注入。

## 设置

左下角菜单 → 设置 → Leader Agent：

- **任务看板**：工作 / 炫酷模式，所有项目共用。
- **自动续行**：Leader 最多被 Worker 唤醒多少次（默认 200，范围 1–10000）。撞上限后回报留在队列，直到你在 Leader 会话里开口；调高会释放，调低不会。
