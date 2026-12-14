# Agent Note: 看板父子卡与子任务

Status: implemented

## Problem

看板卡平铺，leader 把大任务拆给多个 worker 后，卡片互不相关：既看不出子任务归属，也无法约束「子任务没完成，父任务不能验收」。candyapp 已有 `parentId` 交互，本仓按同一语义移植，并补上它没有收口的反向约束。

## Decision

**单父指针 + 一层。** `card.parentId` 存父卡 id，不落 `children`，子卡列表反向派生。父卡是聚合容器，不直接派工；全部直接子卡 `done` 后才允许父卡 `done`，`archived` 不算完成；子卡完成不自动完成父卡，验收仍是 leader 的显式动作。只支持一层：父卡不能有父卡、有子卡的卡不能再作子卡；删除父卡前先删或移走子卡；done 父卡下的子卡不能单独重开。

**约束收口在存储层。** `create` / `update` / `bindSlot` / `remove` 共用同一套校验；工具层只做 `parentId` 三态（字符串、`null`、不传）与 worker 范围闸；派工器先判父卡含子卡，存储层再兜底。错误文案写给模型读：说清规则与下一步改法。

**表示层派生。** 看板从 `parentId` 反向派生子卡：active 父卡渲染全部非归档子卡，done 父卡只渲染 done 子卡；父卡不在可见列表时子卡提升为根卡。父卡信号由直接子卡聚合，全部 done 显示 `ready`（待验收，不是 done）。卡片事实注入给子卡附父卡摘要；正常父卡不能绑槽位、不会进入 `cardIndex`，所以「父卡附子卡列表」只在存量「父卡带槽位」的 legacy 坏状态中出现，不能当成正常父卡的能力。视觉向 Telov 看板对齐：12px 圆角、0.5px 中性描边、10px 元信息、标题最多两行，父卡与子卡共用同一套卡面语言；子卡是 3% 浅灰块，`↳` + sr-only 表达归属，卡 > 块 > 行三级 hover；active 父卡默认展开、done 父卡默认收起。

**文档天花板小幅上调。** usage / limitations / architecture 各新增必须留存的用户可见规则，分别从 2250 / 2440 / 6320 抬到 2361 / 2552 / 6395，调整后仍保持 ≥5% 余量。

## Alternatives considered

- **多前置依赖 `blockedBy`（DAG）**：表达「谁能开始做」，与「拆解—聚合—验收」是两种关系；多父输入与环处理复杂度都显著更高。
- **子卡只给摘要行、点击展开**：链接与 worker 可能各多个，摘要会把关键信息藏起来。
- **按「父卡与子卡同状态」吸收子卡（candyapp 口径）**：active 父卡里的 done 子卡会同时出现在父卡容器与 done 区，同一张卡渲染两遍；本仓改为按「父卡是否渲染它」吸收。
- **允许给 done 父卡挂新子卡**：会造出 done 父卡 + active 子卡的孤儿子卡；写侧直接拒绝。

## Consequences

- 父卡不能直接派工，也不绑槽位；把执行者挂到父卡会被拒并提示改派子卡。
- 归档子卡阻塞父卡完成（done）门禁，必须先删除或移走；归档不是完成，归档父卡不要求子卡完成，active 子卡保留并在投影中提升为根卡；done 父卡下已 done 的子卡可归档，父卡也可归档。删除父卡不级联删子卡。
- 正常父卡没有 worker 槽位，卡片事实只给子卡附父卡摘要；父卡附子卡列表仅用于存量「父卡带槽位」的 legacy 数据。
- 存量盘上若已有父卡绑槽位或更深链路，读取只取一层、看板不渲染更深层，写侧继续拒绝加深。
- 收益：大任务拆解与验收关系进入看板与提示词，leader 不必靠自由文本维护归属。

## Testing

- `tests/cards-store.test.js`：`parentId` 三态、一层双向、完成 / 删除 / 绑卡门禁、索引摘要、归档边界（归档子卡阻塞完成、归档父卡不级联）与正常父卡不进入事实索引。
- `tests/cards-tools.test.js`：create / update / read / list 的 `parentId` 与关系视图；worker 不能改。
- `tests/board-projection.test.js`：子卡吸收、提升为根、`ready` 聚合、排序。
- `tests/card-list-view.test.js`：父子摘要触发 6000 字符截断时的续页 offset。
- `tests/e2e/board-subtasks.e2e.js`：真实宿主里子卡嵌层、展开收起、点子卡开子卡详情、done 父卡默认收起。
