# AI Infra 日报系统架构

[打开交互版](architecture.html) · [四页 draw.io 源文件](architecture.drawio) · [返回文档目录](README.md)

这份图记录 2026 年 12 月 17 日的代码。交互版可下载到本地单独打开。点选模块可查看直接关联，再点文件名查看谁依赖它、它依赖谁。也可在「源码依赖索引」搜索 `dailyPaperMatch` 等函数名，找到调用它的文件。

| 视图 | 适合查什么 |
| --- | --- |
| [01 模块与依赖](architecture.svg) | 哪个入口调用哪个服务，哪些模块共享模型、SQLite、规则文件和前端模板 |
| [02 采集与排序](architecture-collection.svg) | RSS 不完整时如何补查，关注作者与论文链接如何合并，哪些论文优先核验 |
| [03 日报筛选](architecture-review.svg) | 多组关键词与语境词怎样匹配，何时触发跨句复核，模型如何改判方向 |
| [04 关键词验证](architecture-keywords.svg) | 信源扩展的粗筛、精筛、通过和独立支持数有什么区别，资讯助手如何对比组合 |

## 01 模块与依赖

![入口、应用服务、规则与适配模块、外部服务和持久化之间的调用关系](architecture.svg)

总图将职责相近的文件合并展示。交互索引按文件展开，扫描了 `src/` 中的 TypeScript 文件及 `scripts/preview-pages.mjs`，共 98 个文件、494 条项目内直接导入关系。已排除纯类型导入和第三方包。索引记录静态依赖，不代表某次运行的调用次数。回调注入和外部脚本调度需结合总图理解。

例如，命令行入口创建工作台时向 `createReviewServer` 注入 `runProjectAgent` 回调。服务端收到助手请求后调用回调，助手再调项目工具。因此，单看 `server.ts` 的导入列表看不到这条完整路径。

## 02 采集与排序

![论文发现、候选合并、核验优先级、批量重试及正式采集清单](architecture-collection.svg)

**核验优先分影响处理顺序。** 先安排显式指定的论文和各发现渠道的代表，再处理其余候选。一次最多核验 20 个编号。请求超时可重试整次请求，部分成功时保留已核验项，只补查缺失项。回看窗口、署名和正式标题摘要仍须复查。

## 03 日报筛选

![日常筛选的同句匹配、跨句补充、模型复核、选稿与程序校验](architecture-review.svg)

**同组内的关键词任选一个，语境词为空时不设附加条件。** 配了语境词时，严格匹配要求同一标题或同一摘要句命中至少一个关键词和至少一个语境词。组与组之间独立判断。短语匹配处理大小写、空白、连字符和部分英文复数形式。

以 `coding agent` 和 `kernel` 为例，假设只启用这一组，前者为关键词，后者为语境词。以下为演示用的输入。

| 标题或摘要片段 | 匹配分 | 进入哪一步 |
| --- | --- | --- |
| 标题为 Coding Agents for Kernels | 10 | 严格命中，参加选稿 |
| We thus present a coding agent for kernels. | 8 | 贡献句命中，参加选稿 |
| A coding agent generates kernels. | 6 | 普通摘要句命中，参加选稿 |
| We introduce a coding agent. It generates kernels. | 8 | 语境词在另一句，先复核是否为同一贡献 |
| We introduce a coding agent. | 0 | 缺少所需语境，排除 |

同为 8 分，处理路径可以不同。API 评估按批次组装匹配规则、已启用方向说明及带编号的标题和摘要。模型在同次复核中判断原方向和可替代方向，返回方向或排除结论、证据句编号与中文理由。程序还原原文并检查完整性。只有直接贡献可以继续选稿，最终编辑仍会检查重复报道和技术价值。

## 04 关键词验证

![信源扩展的样本排序与分批核验，以及资讯助手的规则回放和比较](architecture-keywords.svg)

**三个数字用于三个不同决策。** 日报匹配分表示证据位置，核验优先分安排网络查询顺序，关键词验证的样本排序分安排送审顺序。信源扩展先比较完整规则匹配分，再比较调整后的排序分。仅命中近似短语或引用标题的结果，若缺少必需语境，仍会被排除。

「关键词验证」中的粗筛、精筛和通过计数对应历史补查，最终独立支持数合并近期和历史样本，剔除输入参考论文，按编号和标题去重。一组有至少 3 篇独立论文支持才可推荐。这条门槛针对关键词组合，日报选稿没有固定的分数线或篇数配额。

## 代码入口

| 模块 | 主要实现 |
| --- | --- |
| 日报调度与配置快照 | [一键脚本](../run-daily-news.ps1) · [命令行入口](../src/bin/news.ts) |
| 采集与本地筛选 | [多源采集](../src/collectors/daily.ts) · [论文规则](../src/app/paper-interests.ts) · [其他资讯规则](../src/app/news-policy.ts) |
| 论文核验与证据评分 | [发现与元数据核验](../src/collectors/paper-search.ts) · [证据位置与技术约束](../src/app/paper-relevance.ts) |
| 样本与关键词验证 | [样本排序](../src/app/setup-paper-ranking.ts) · [模型证据校验](../src/app/setup-keyword-review.ts) · [组合比较](../src/app/keyword-comparison.ts) · [助手复核](../src/app/assistant-keyword-review.ts) |
| 论文复核与选稿 | [方向与证据校验](../src/app/paper-review.ts) · [API 模型评审](../src/app/llm-assessment.ts) · [Codex CLI 调度](../run-daily-news.ps1) |
| 校验与存储 | [日报校验](../src/app/daily.ts) · [写入事件与日报](../src/app/import-digests.ts) · [SQLite](../src/db/connection.ts) |
| 工作台与资讯助手 | [本地服务](../src/web/server.ts) · [助手工具](../src/app/project-agent-tools.ts) · [信源扩展](../src/app/collection-setup.ts) · [奖项更新](../src/app/award-updates.ts) |
| 公开阅读站 | [公开快照](../src/app/public-snapshot.ts) · [页面导出](../scripts/preview-pages.mjs) · [部署指南](deployment.md) |
