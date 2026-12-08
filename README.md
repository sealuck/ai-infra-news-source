# AI Infra 日报

后台提供采集、LLM 评估和本地编辑工作台，`public/` 提供可独立部署的静态阅读站。[公网部署与 LLM 配置](docs/deployment.md)

## 安装本地工作台

装好 [Node.js 24.14.1 或更新的 24.x](https://nodejs.org/)，解压工作台安装包。Windows 双击 `install.cmd`，Linux 运行 `sh ./install.sh`。新安装会在本地创建数据库。查看[安装文档](docs/install.md)和[依赖清单](docs/dependencies.md)。

首次启动可接受推荐端口，也可输入自己的端口。安装脚本会记住端口，并打印固定入口，例如[本地工作台](http://127.0.0.1:4317/inbox)。Windows 可以从桌面快捷方式打开。要使用资讯助手，在「采集设置 → 模型后端」选定模型。开发见[项目工具](docs/project-agent-tools.md#可选开发模式)。

可在[信源扩展](http://127.0.0.1:4317/configure?tab=setup)中填写兴趣或参考论文，也可用 `install.cmd --setup` 或 `sh ./install.sh --setup` 启动并显示该入口。分析在工作台后台运行，切回该页可查看进度或结果。关键词优先用本地论文和 RSS 快照验证，覆盖不足时合并联网补查。只有排序靠前的候选进入模型精筛。确认勾选项后，工作台会把选中项加入现有采集范围。

可选导入 [arXiv 官方元数据快照](https://www.kaggle.com/Cornell-University/arxiv)，扩大本地验证范围。将解压的 `arxiv-metadata-oai-snapshot.json` 导入工作台使用的数据库。

```sh
npm run news -- import-arxiv-metadata --db var/news.sqlite --file arxiv-metadata-oai-snapshot.json
```

## 运行

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run news -- replay --issue 2026-11-23
npm.cmd run news -- replay --issue 2026-11-24
npm.cmd run news -- inbox --topic compiler/codegen --organization pytorch --from 2026-11-23
npm.cmd run news -- show --event wllama-4
```

回放默认使用 `var/replay/november-2026.sqlite`。各命令都接受 `--db <path>`，可选用单独的数据库。已有的采集 JSON 只供读取。重复回放同一输入返回已有报告，变更后的输入使用另一个数据库验证。

查看未归档条目的 `id`、`state_version` 后可执行归档，再按子主题查询。

```powershell
npm.cmd run news -- review --item <id> --action archive --version 0 --request <stable-request-id> --note "阅读实验部分"
npm.cmd run news -- archive --topic compiler/lowering --organization cornell
npm.cmd run news -- report --issue 2026-11-23
```

归档记录也支持 `--action restore` 和 `--action delete`。日期筛选采用北京时间自然日，`--from` 和 `--through` 都包含对应当天。没有确切公开日期的归档条目可用归档日期筛选。

## 样本和来源

`examples/fixtures/november-2026.json` 使用随代码提供的脱敏采集样本，可在新检出的项目上离线回放。关联决定是预置的人工评估结果。11 月 24 日用历史原帖模拟隔日补采，保留原帖自己的发布时间。若旧回放库仍记录此前的完整采集快照，请用 `--db` 指向新库重放这组样本。

`src/app` 实现采集、回放、主题查询和审核事务，`src/db/migrations` 保存迁移。

## 第二阶段论文闭环

## 脚本采集与日报发布

固定采集读取 [跟踪名单](config/watchlist.seed.json) 和 [查询配置](config/queries.json)。从 2026-12-03 起，采集在北京时间 13:00 截止后执行。输出保存在 outputs 目录，包含证据 ID、采集覆盖状态与清单哈希。新增候选作者先提议。

    npm.cmd run build
    npm.cmd run news -- collect-daily --issue 2026-11-24 --db var/review-preview/nov23.sqlite
    npm.cmd run news -- review-daily --file outputs/daily-manifest-2026-11-24.json
    npm.cmd run news -- publish-daily --file outputs/daily-manifest-2026-11-24.json --assessment outputs/daily-assessment-2026-11-24.json --db var/review-preview/nov23.sqlite

脚本读取 GitHub 发布和合入、X 镜像与 FxTwitter、arXiv 分类和指定作者，以及配置的官方 RSS/Atom。OpenAlex 可补充作者近期论文与代表作。论文按版本的提交时刻划窗，并单列列表公告日期。页面上限、缺失时间及读取失败会记入覆盖记录。 [依赖与外部服务配置](docs/dependencies.md)

固定采集清单保留在后台供筛选与追溯。面向阅读的资讯通过 publish-daily 发布，必须包含中文标题和中文短评。网页类型筛选包含全部、论文和其他。轻量论文短评标记 reviewDepth 为 brief，后台不会预取全文。

Agent 按[跨来源日报评估](prompts/daily-edition.md)审阅候选。关键词提示只供初筛，所有候选保存在清单中。发布使用清单中的证据归入本期或近期补充。

### 资讯与归档

采集和 Agent 评估使用 arXiv 摘要页的标题、摘要、作者与版本。选择「归档所选」会先保存本地归档。审核服务随后在后台按需核验已配置作者的署名、个人主页、机构和代表作，将结果和出处补进归档快照。服务启动后会继续处理排队的论文。详情会显示正在核验或仍有待核验的状态。

`collect` 联网提取 arXiv 论文元数据，支持明确 ID、分类和作者名三种入口。作者资料与代表作通过公开个人主页、机构和论文原文核验。分类列表只给公告日期时保留日期精度，来源失败会进入覆盖记录。Agent 在 Codex 中读取清单，按 [论文评估说明](prompts/daily-review.md) 生成带证据 ID 的 JSON，再由 `publish` 校验并入库。

已归档页可勾选条目取消归档或删除，详情页也提供这两项操作。取消归档后，条目按收录日期回到相应的资讯列表。删除会清除所选版本的归档快照、编辑和评论，审核记录用于避免采集时重复添加同一版本。

```powershell
npm.cmd run build
npm.cmd run news -- collect --issue 2026-11-23 --paper 2611.25636 --category cs.PL --limit 2
npm.cmd run news -- manifest --issue 2026-11-23
npm.cmd run news -- publish --issue 2026-11-23 --assessment path/to/assessment.json
npm.cmd run news -- serve
```

「当日资讯」显示最近一期日报的未归档条目。「历史资讯」收录更早的未归档条目和原来的略过记录。新一期日报发布后，历史按收录日期自动更新。回溯窗口默认 3 个月，可调整月数或指定收录日期范围。两个页面共用作者、组织、项目、主题、标签和关键词筛选，并支持直接归档。

网页入口为 [当日资讯](http://127.0.0.1:4317/inbox) 和 [历史资讯](http://127.0.0.1:4317/history)。命令行可用 `npm.cmd run news -- history --months 6 --keyword tenon` 搜索历史。通过 `npm.cmd run news -- export archive --output var/export` 按主主题、年和月导出已归档条目的 Markdown。服务默认库为 `var/news.sqlite`，试验可在各命令加上相同的 `--db`。

历史日报通过 `npm.cmd run news -- import-digests --db <数据库> --file inputs/digests-2026-11-16-to-23.json` 补录。它按成果与版本合并条目，为同一成果关联各期收录记录，并保留已有编辑和归档状态。可用同一文件重复执行。

收录的 arXiv 论文直接开放详情。评读内容随 Agent 发布入库，官网题录、原文署名和章节锚点由网页服务在后台按 arXiv 版本补齐和缓存。历史导入只有短评时，详情先展示短评与可用的原文证据。证据补齐可用 `npm.cmd run news -- enrich-papers --db <数据库>` 提前执行，临时失败只重试未取得的来源。归档可从网页发起。

论文奖项从 [会议奖项清单](config/paper-awards.json) 读取。批量录入用 `node --env-file-if-exists=.env scripts/import-paper-awards.mjs <名单.json>`。名单为 JSON 数组，每条填写 `venue`、`year`、`award`、`title`、`sourceUrl`，并尽量提供 `doi`、`arxivId`、`paperUrl`、出版署名顺序 `authors` 和明确的公告日期 `announcedOn`。颁奖题名或年份与出版记录有明确差异时，可提供 `paperTitle` 和 `paperYear`。导入会用 OpenAlex 核对论文和作者。历史回填可加 `--identifiers-only`，跳过标题搜索，或加 `--recheck-partial` 复核仅部分作者已确认的记录。同一名单可重复导入，待核对条目会保留，已确认的作者身份用于日报和详情自动标注。日常展示直接读取本地清单。

用 `npm.cmd run news -- kimi-preview --db <数据库> --paper 2611.13741v1` 获取并缓存 papers.cool 的 Kimi 问答正文。Agent 用问题、方法和实验问答起稿，回原文核对数字及范围，再把采用的线索、核验结果和 papers.cool 地址写入详情。论文的 Kimi 预读和详细评读按需启动。

### 条目检索与编辑

主题在固定的筛选控件内逐级展开。选择任一级都会包含其所有子主题。作者、组织和项目按规范化名称聚合筛选值。资讯与归档列表可勾选「只看论文」，并叠加日期、主题、标签和关键词筛选。选择多个标签时，条目需要同时具备所选标签。关键词支持中文子串和英文拼写近似匹配。

网页的「资讯助手」可用自然语言检索本地资讯，结果可以直接打开论文详情页。也可联网补查，并附上公开来源链接。

```powershell
npm.cmd run news -- search --db var/review-preview/nov23.sqlite --topic compiler/lowering/pim --keyword teonn
npm.cmd run news -- show --db var/review-preview/nov23.sqlite --event arxiv:2611.25636
```

点击「编辑本节」即可原位修改正文。「评论本节」打开侧栏，选中文本后点击可带上引用。评论与论文版本关联。详情编辑使用独立版本号，归档导出使用审核当时的快照。Codex 可按[条目评读说明](prompts/entry-review.md)将评读写回详情。

正文公式使用本地 KaTeX 0.19.1 渲染。编辑时用 `$2^r$` 写行内公式，用 `$$y=Ax$$` 写独立公式。也支持 `\(...\)` 和 `\[...\]`。原始 LaTeX 随正文保存。
