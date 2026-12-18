# AI Infra 命令参考

在安装目录或已编译的源码目录运行以下 Node 命令。源码目录还可以用 `npm run news -- <命令>`。先用 `node dist/src/bin/news.js workbench-location` 查看当前的数据库和端口。

工作台、日报和公开导出优先读取显式指定的 `--db PATH`，再读取工作台保存的数据库路径。全新安装使用 `var/news.sqlite`。仅有旧版数据库时会沿用原路径。需要临时指定其他数据库时，给同一批操作传入相同的 `--db PATH`。离线回放默认使用独立的 `var/replay/` 目录，查询回放结果需指定对应数据库。

## 查询、审核与导出

```sh
node dist/src/bin/news.js inbox --topic compiler/codegen
node dist/src/bin/news.js history --months 6 --keyword teonn
node dist/src/bin/news.js show --event arxiv:2611.25636
node dist/src/bin/news.js report --issue 2026-11-23
node dist/src/bin/news.js archive --topic compiler/lowering
node dist/src/bin/news.js export archive --output var/export
```

运行 `inbox` 取得实际的条目 `id` 和 `state_version` 后，可执行审核。替换示例中的条目、版本和请求标识。

```sh
node dist/src/bin/news.js review --item ITEM_ID --action archive --version 0 --request REVIEW_REQUEST_ID
```

审核还支持 `restore` 和 `delete`。日期按北京时间自然日计算，`--from` 和 `--through` 均包含所填日期。无确切公开日期的归档条目可用归档日期筛选。

## 导入数据

历史日报导入按成果与版本合并，保留已有编辑和归档状态。同一个文件可重复导入。arXiv 元数据导入可扩大本地关键词验证的样本范围。 [arXiv 元数据快照](https://www.kaggle.com/Cornell-University/arxiv)

```sh
node dist/src/bin/news.js import-digests --file digests.json
node dist/src/bin/news.js import-arxiv-metadata --file arxiv-metadata-oai-snapshot.json
```

## 核对已收录论文

```sh
node dist/src/bin/news.js enrich-papers
node dist/src/bin/news.js enrich-papers --status --issue 2026-12-11
node dist/src/bin/news.js kimi-preview --paper 2611.13741v1
```

`enrich-papers` 补齐已有论文证据。用 `--issue` 指定一期，省略时检查全库。加 `--status` 仅读本地记录，不联网、不执行迁移。输出按版本列出作者署名、机构、作者身份和奖项。时间 `retryAfter` 表示下次允许重试的 UTC 时间。

工作台后台和命令行共用核验流程。arXiv 网页超时、缺失或未给出机构时，程序会下载相同版本的 PDF（上限 64 MiB），只解析首页的文字层和署名脚注。复杂排版可由已配置的模型从公开署名片段中选择机构，程序再比对原文。无法确认个人对应关系时只列论文单位。扫描件、未署机构或版本不符的论文可能仍无机构信息。模型不负责判定作者身份或奖项。

| 状态 | 含义 |
| --- | --- |
| `verified` | 已找到依据。奖项表示至少有一位作者命中，人数见 `awardCount` |
| `partial` | 仅部分作者有可核实的身份 |
| `unmatched` | 已检查，现有资料中未匹配到 |
| `pending` | 尚未检查或仍待重试 |
| `unavailable` | 缺少可用来源或核验条件 |

Kimi 预读按需获取并缓存问答。评读时以论文对应版本的原文核对方法、数字和实验条件。 [条目评读说明](../prompts/entry-review.md)

## 更新公共奖项库

在源码或安装包根目录执行 `npm run awards:update`，也可在「采集设置 → 论文奖项」点击「更新奖项库」。命令仅使用 Node.js，更新奖项、已核实的作者 ID 和重点机构规则。无需 Codex、模型服务或 OpenAlex 密钥。

默认每月首次启动本地工作台时在后台检查一次。检查成功后本月不再自动联网，失败则下次启动重试。可在同一页面关闭自动检查，手动更新仍然可用。页面显示公共记录数、仍需核实作者身份的记录数和上次成功检查时间。命令行更新后，已打开的工作台可重启以载入新机构规则。

客户端从 `https://sealuck.github.io/ai-infra-news/data/awards/manifest.json` 读取清单，仅下载内容变化的年份或机构文件。所有文件通过 SHA-256 和格式检查后才切换版本。离线、文件不完整或校验失败时保留旧版。缓存位于 `var/award-data/`，随安装包提供的原始数据保留在 `config/`。内置数据发生变化时工作台会优先使用新内置数据，再检查更新。

### 本地补充

以下两个文件均可选，更新不会写入这些文件。迁移安装目录时请一并复制。

- `var/overrides/paper-awards.json` 使用下文的奖项数组格式。同一年份、会议、奖名和论文标题的本地记录整体优先，其他记录追加。保留 `workIndex` 和已核验的 `matchedAuthors` 才能按身份高亮。
- `var/overrides/paper-credit-highlights.json` 可用 `{"institutions":["Example Labs"],"exclude":["Example Inc"],"institutionDisplayNames":{"Example Labs":"示例实验室"}}` 添加或排除机构、修改显示名称。修改后重启工作台。

## 维护论文奖项

以下供数据维护者使用。可人工或通过支持联网和运行命令的 Agent 按[维护流程](../prompts/monthly-awards.md)逐项核查。源码目录运行 `npm run awards:list` 可从维护目录生成来源清单。日报不触发奖项采集。维护者审核后随[公开站点](deployment.md#更新-github-pages)发布，普通用户无需配置维护任务。

手动工具 `npm run awards:sync -- --year 2026 --venue NeurIPS --dry-run` 仅支持 NeurIPS、ICML、ICLR 和 AAAI 的固定公告格式。其他来源使用通用导入命令。

导入文件为 JSON 数组，每条填写 `venue`、`year`、`award`、`title` 和 `sourceUrl`。可补充 `doi`、`arxivId`、`paperUrl`、按原顺序记录的 `authors` 和公告日期 `announcedOn`。颁奖题名或年份与出版记录有差异时，可填 `paperTitle` 和 `paperYear`。

使用 `node scripts/award-coverage.mjs var/awards-2026.json` 核对独立整理的公告清单。退出码 2 表示报告中仍有未完成来源。加 `--missing` 可生成待补录数组。按会议、年份、奖名和论文区分记录，同篇不同奖可以共存。报告中 `verified` 只表示所列公告与库中记录核对通过，作者身份缺口另见 `pending`。程序无法发现人工或 Agent 在清单和计数中同时遗漏的奖项。

```sh
node --env-file-if-exists=.env scripts/import-paper-awards.mjs awards.json
```

联网核对需设置 `OPENALEX_API_KEY`。使用 `--metadata-only` 可先录入公告，稍后再核对作者。历史回填可加 `--identifiers-only` 跳过标题搜索，或用 `--recheck-partial` 复核仅部分作者已确认的记录。 [依赖与额度](dependencies.md#openalex-免费额度)

## 日报采集与发布

从工作台使用的数据库采集候选。准备好评估 JSON 后，再将同一清单与评估一起发布到本地工作台。下面用示例期次说明命令，实际执行时替换日期和文件名。 [资讯处理规则](news-processing.md) · [日报评估要求](../prompts/daily-edition.md) · [公开部署](deployment.md)

```sh
node dist/src/bin/news.js collect-daily --issue 2026-12-11
node dist/src/bin/news.js review-daily --file outputs/daily-manifest-2026-12-11.json
node dist/src/bin/news.js publish-daily --file outputs/daily-manifest-2026-12-11.json --assessment outputs/daily-assessment-2026-12-11.json
```

单独采集已知论文时用 `collect`，可按论文 ID、分类或作者名获取 arXiv 候选，随后用 `manifest` 查看清单、`publish` 写入审核结果。 [论文评估规则](../prompts/daily-review.md)

## 源码测试与离线回放

```sh
npm ci
npm test
npm run news -- replay --issue 2026-11-23 --db var/replay/november-2026.sqlite
npm run news -- replay --issue 2026-11-24 --db var/replay/november-2026.sqlite
```

回放读取源码目录自带的脱敏样本和预置评估。11 月 24 日的样本用历史原帖模拟隔日补采，保留原帖的发布时间。原样重复回放会复用已有报告，测试变更后的输入时使用另一份数据库。 [编译与打包](install.md#从源码构建)
