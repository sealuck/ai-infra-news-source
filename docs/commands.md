# AI Infra 命令参考

在安装目录或已编译的源码目录运行以下 Node 命令。源码目录还可以用 `npm run news -- <命令>`。涉及同一批资讯的操作应传入同一个 `--db` 路径，将示例中的 `var/news.sqlite` 换成工作台实际使用的数据库。

## 查询、审核与导出

```sh
node dist/src/bin/news.js inbox --db var/news.sqlite --topic compiler/codegen
node dist/src/bin/news.js history --db var/news.sqlite --months 6 --keyword teonn
node dist/src/bin/news.js show --db var/news.sqlite --event arxiv:2611.25636
node dist/src/bin/news.js report --db var/news.sqlite --issue 2026-11-23
node dist/src/bin/news.js archive --db var/news.sqlite --topic compiler/lowering
node dist/src/bin/news.js export archive --db var/news.sqlite --output var/export
```

运行 `inbox` 取得实际的条目 `id` 和 `state_version` 后，可执行审核。替换示例中的条目、版本和请求标识。

```sh
node dist/src/bin/news.js review --db var/news.sqlite --item ITEM_ID --action archive --version 0 --request REVIEW_REQUEST_ID
```

审核还支持 `restore` 和 `delete`。日期按北京时间自然日计算，`--from` 和 `--through` 均包含所填日期。无确切公开日期的归档条目可用归档日期筛选。

## 导入数据

历史日报导入按成果与版本合并，保留已有编辑和归档状态。同一个文件可重复导入。arXiv 元数据导入可扩大本地关键词验证的样本范围。 [arXiv 元数据快照](https://www.kaggle.com/Cornell-University/arxiv)

```sh
node dist/src/bin/news.js import-digests --db var/news.sqlite --file digests.json
node dist/src/bin/news.js import-arxiv-metadata --db var/news.sqlite --file arxiv-metadata-oai-snapshot.json
```

## 核对已收录论文

```sh
node dist/src/bin/news.js enrich-papers --db var/news.sqlite
node dist/src/bin/news.js kimi-preview --db var/news.sqlite --paper 2611.13741v1
```

`enrich-papers` 补齐已有论文证据。Kimi 预读按需获取并缓存问答。评读时以论文对应版本的原文核对方法、数字和实验条件。 [条目评读说明](../prompts/entry-review.md)

## 维护论文奖项

导入文件为 JSON 数组，每条填写 `venue`、`year`、`award`、`title` 和 `sourceUrl`。可补充 `doi`、`arxivId`、`paperUrl`、按原顺序记录的 `authors` 和公告日期 `announcedOn`。颁奖题名或年份与出版记录有差异时，可填 `paperTitle` 和 `paperYear`。

```sh
node --env-file-if-exists=.env scripts/import-paper-awards.mjs awards.json
```

联网核对需设置 `OPENALEX_API_KEY`。使用 `--metadata-only` 可先录入公告，稍后再核对作者。历史回填可加 `--identifiers-only` 跳过标题搜索，或用 `--recheck-partial` 复核仅部分作者已确认的记录。 [依赖与额度](dependencies.md#openalex-免费额度)

## 日报采集与发布

从工作台使用的数据库采集候选。准备好评估 JSON 后，再将同一清单与评估一起发布到本地工作台。下面用示例期次说明命令，实际执行时替换日期和文件名。 [资讯处理规则](news-processing.md) · [日报评估要求](../prompts/daily-edition.md) · [公开部署](deployment.md)

```sh
node dist/src/bin/news.js collect-daily --issue 2026-12-11 --db var/news.sqlite
node dist/src/bin/news.js review-daily --file outputs/daily-manifest-2026-12-11.json --db var/news.sqlite
node dist/src/bin/news.js publish-daily --file outputs/daily-manifest-2026-12-11.json --assessment outputs/daily-assessment-2026-12-11.json --db var/news.sqlite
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
