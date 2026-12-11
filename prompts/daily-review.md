# 论文评估

读取 `news manifest --issue YYYY-MM-DD` 的输出。以论文原文、作者与机构页面、代表作原文为证据，确认摘要中的术语和性能数字。按主题相关性、贡献与证据排序。输出 JSON，保持 `runId` 和 `manifestHash` 与清单一致，每篇候选恰好一个决定。

- 首次成果用 `new_event`，实质修订用 `material_revision`，后者补 `previousKey` 和摘要中的 `versionDelta`。同一成果补证用 `add_evidence` 并注明 `evidence`。相关性不足或待核对用 `exclude` 或 `defer` 并填写 `reason`。
- 新成果或修订的 `draft` 包含 `topicId`、`reasonToRead`、`evidence` 和 `summary`。主题 ID 来自 `config/topics.json`，证据 ID 来自该候选的 `allowedEvidence`。
- 对每篇收录论文，在发布前运行 `news kimi-preview --db 数据库 --paper arXiv完整版本ID`。阅读返回的问答正文，用其研究问题、方法和实验回答起稿，核对原文后写入 `summary`。把返回的 `source` 加入 `summary.researchLinks`，并在 `summary.reading` 记录采用的线索和核对结果。若服务没有返回正文，记录预读状态，用原文完成评读。
- `summary.authorBackground` 先交代原文署名单位、课题组、主要作者及与本研究相关的代表作和作者角色，并说明无法核实的部分。使用原论文、作者主页、课题组或出版方页面核验，链接写入 `summary.researchLinks`（每项含 `label` 和 `url`）。
- 前期工作有多个版本时，逐个核对文中提到的作者和角色是否出现在所引版本的署名或脚注中，并链接到该版本。实验描述区分实体硬件、模拟器和仅编译检查。
- `summary` 同时给出 `problem`、`contributions`（列表）、`results`（逐项给出 `result`、`conditions`、证据列表 `evidence`）、`approach`。结果注明基线、硬件、工作负载和局限。`summary.reading` 按[条目评读说明](entry-review.md)写出实际核验的说法、对应图表链接及确认、更正或仍存疑的结论。临近版本只有实质变化时才比较。
- 发布前复核原始日期、论文版本和归档状态。归档由用户在网页完成，采集和 Agent 评估只创建待办。
- 对入选且需要展开的论文，按 [条目评读说明](entry-review.md) 补写详情。优先复用现有评读和证据，根据需要预读和查原文。
