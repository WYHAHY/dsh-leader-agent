# Agent Note: worker 归属跟派它的 leader

Status: implemented

## Problem

项目记录允许两个项目指向同一目录，worker 的 cwd 又必然跟着它的 leader 走（`resolveWorkerCwd` 取 `directoryOfLeader`）。而 worker 归属只按 cwd 判：`session-index.js` 建「目录 → 项目」映射，撞车时先注册的赢。

于是同目录下第二、第三个项目派出的 worker 全被列进第一个项目：项目树里另两个项目展开是空的，会话标签栏把它们挂到第一个项目组，看板入口（`resolveBoardAccessFromRegistry`）也读同一张表——打开那些 worker 时显示的是第一个项目的卡。建卡归属走 `resolveProjectOfSession` 的 cwd 分支，同样错到第一个项目。

这取代了[项目作用域与角色槽位](../architecture/2026-10-23-project-scope-and-role-slots.md)的「同目录先注册者拿归属」与[看板按项目组织](../feature/2026-10-27-project-bound-board.md)的 worker 目录归属部分。

## Decision

把 worker 登记表的父会话指针（`parentSessionId`）提到目录之前：worker 先按父会话落到它的 leader，再按 `leaderSessionId` / `retiredLeaderSessionIds` 落到项目；父会话查不到（旧记录、项目已删重建、父会话不属于任何项目、登记表读不到）才回落到目录判据。`resolveProjectOfSession` 的 worker 分支走独立的「当前 + 退役 leader → 项目」归属表，建卡与看板入口因此同源；`leaderIndex` 仍只放当前 leader，`isLeaderSession` 不会把退役者认成 leader。

父会话优先只在 worker 身份成立时才读登记表：`sessionsByProject` 一次读全量，`resolveProjectOfSession` 先问 `isWorkerSession` 再决定要不要读盘，普通会话与 leader 不多付一次读。

## Alternatives considered

- **保持目录判据，要求用户给每个项目一个独立子目录**：把编排语境的问题变成用户的目录布局约束——同一个仓库跑多条线（一个 worktree 一条）直接没法用，与「多项目并行」的定位冲突。
- **撞车时按 worker 登记顺序轮流分配，或让用户逐条选**：都要为每条 worker 做一次人工归属，换 leader 后旧记录还会漂；父会话指针本来就在登记表里。
- **把 `projectId` 写进 worker 会话头**：宿主会话头是封闭字段、仓外插件不能新增 session event 类型（capability-gaps 第 8 条），这条不成立。

## Consequences

同目录下的多个项目分得清自己的 worker。代价是 `sessionsByProject` 每次多读一遍登记表（与 `lastUsedAt` 各一次）；登记表不可用（缺失、损坏、合法 JSON 但含非对象记录）或读取回调失败时，worker 父会话归属与排序分别回落目录、会话库顺序，服务内只告警一次而不 reject——那时仍是先注册的项目吃掉全部 worker。目录判据保留为兜底，不删。

启动时 `isWorkerSession` 的内存集合由 `workers.list()` 异步灌入；灌入完成前，worker 仍按 cwd 兜底（与旧行为一致），完成后才走父会话。这个短暂窗口接受：它只影响启动瞬间的读路径，不写归属、不改变旧数据，也不阻塞项目树与建卡；为它加启动等待不值得。

收益：一个目录挂多个项目时 worker 落在派它的项目下，项目树、会话标签栏、看板入口与建卡归属不再错到第一个项目。

## Testing

`tests/project-session-index.test.js`：同目录两项目按父会话分开、退役 leader 仍认、父会话不属于任何项目时回落目录、服务层聚合、worker 建卡的归属，以及 service 级退役父会话解析、登记表回调 reject 与合法 JSON 非对象记录的回落。双向读数：撤掉 `src` 修复后新增回归用例变红，还原全绿。
