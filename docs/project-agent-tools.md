# AI Infra 项目工具

根据任务按需使用本页。用 `node dist/src/bin/news.js workbench-location` 查看当前工作台的数据库路径，将下文的 `DATABASE_PATH` 替换为该路径。

## 网页资讯助手

用原有的 `serve` 命令启动即可进入普通模式。配置工作台的「模型后端」后，同一个资讯助手可以检索、归档、关注作者、修改资讯标签和回测论文关键词。普通模式直接使用本地业务工具，安装时只需应用原有的 Node 环境。

检索问题先匹配当日资讯、历史和归档。论文结果可直接打开详情页，在当前浏览器提交的归档任务成功后会定位到已归档列表中的对应条目。对话会随页面切换保留。

本地检索工具 `search_entries` 每页最多返回 12 条。用户要求整理整期时，助手按 `nextCursor` 继续读取，直到 `remaining` 为 0。翻页时只传 `cursor` 即可沿用原条件。游标在本次回答中有效。检索结果在翻页期间发生变化时，工具会提示上次剩余条数，并要求重新检索。

用 `edition=YYYY-MM-DD` 查指定日报，包括已经归档的条目和近期补充。`from` 和 `through` 按原始发布日期筛选，`author` 和 `organization` 只匹配署名。个人当日列表用 `view=inbox`，全部未归档用 `view=unarchived`。在下一轮用 `resume=true` 续查，服务会重新核对上一轮结果。用 `read_entry` 的 `id=previous:L3` 读取上一轮第 3 条引用。长作者列表可按 `nextBylineOffset` 继续读取。

### 让助手比较论文关键词

只问某篇论文能不能被找到，助手会用 `compare_paper_keywords` 在本地回放。先传 `references`（最多 5 个 arXiv 编号或链接），可查参考论文及现有规则命中情况。再附上最多 8 组 `groups`，每组提供一个 `keyword` 和可选的 `context`。组间独立匹配，参考论文及其其他版本、同标题副本都不算独立支持。全部参考论文都在研究加速器算子时，默认保留这一条件。缺少指定版本时，可先通过「信源扩展」检索原文。

需要推荐时，助手使用 `review=true`，把入围样本的标题和完整摘要、关键词组合及参考论文发给配置的模型。每组先抽 4 篇，支持不足时最多再取 4 篇。多组共用论文时合并送审，每次工具调用最多发出 4 批评审请求，可能消耗额外的模型额度。同一轮内相同的方向、规则、参考论文和样本可复用结论。每个肯定结论都要附上能在该篇论文核对的原文片段。

工具分别返回规则命中数、模型复核数和通过数，并给出误命中的例子。明确要求保存后，助手才会用 `apply=true` 和已有方向 `topic` 生成预览。新增组必须各有至少 3 篇独立样本通过贡献核验。确认时整批写入，任一组验证失败或原有规则已变更，整批都不会写入。

### 联网与模型配置

助手也可用公开关键词联网检索，并附上来源链接。可用 `BRAVE_SEARCH_API_KEY` 配置通用网页搜索。默认尝试 DuckDuckGo，通用搜索受限时查询 Crossref 和维基百科。搜索服务会收到提交给它的关键词。

Pi 负责工具循环。DeepSeek 和 OpenAI 兼容服务使用支持工具调用的模型。Codex 使用本机已登录的 CLI。API 后端会接收工具查询得到的项目内容，机密配置由服务端使用。

### 可选开发模式

要从同一个助手修改源代码或运行测试，在 `serve` 命令加上 `--project-dev`。

- Windows 使用系统的 AppContainer 和 Job Object。准备 PowerShell 7（`pwsh.exe`），并将其加入 PATH，也可以用 `AI_NEWS_PROJECT_PWSH` 指定可执行文件的完整路径。开发模式无需 WSL。
- Linux 使用系统软件源中的 `bwrap` 和启动工作台的 Node 环境。系统需允许 bubblewrap 创建用户和网络命名空间。

Windows 开发命令在项目的临时副本中运行。成功退出后，助手会检查路径和原文件内容，再把源码等改动写回项目。失败命令的改动会丢弃，超时还会终止该命令的整个进程树。使用 `Test-AiInfraProject` 执行与 `npm test` 相同的编译和完整测试套件，使用 `Invoke-AiInfraNode` 执行其他 Node 命令。

沙箱中的数据库是只读副本，正式写入仍走业务工具。Windows 通过 `$env:AI_INFRA_DATA_SNAPSHOT` 提供副本路径，Linux 使用 `/workspace/var/project-data/news.sqlite`。生成的 `dist` 和临时文件只保留在任务期间。

## 关注、标签和论文关键词

在仓库根目录运行。修改 TypeScript 后先用 `npm run build` 更新 CLI。把下表参数写成 UTF-8 JSON，再执行：

```powershell
node dist/src/bin/news.js project-action --db "DATABASE_PATH" --action <操作> --file <参数文件>
```

默认以只读方式打开数据库，输出预览。需求明确要求保存时加 `--apply`。命令会按当前数据重新校验变更。试验或回测时用默认模式。

| 操作 | JSON 参数 | 行为 |
| --- | --- | --- |
| `follow-author` | `{"name":"Alice Example","handle":"@alice"}` | 按 X 账号查重并建立关注。 |
| `add-label` | `{"entry":"arxiv:2505.23819","labels":["formal verification"]}` | 给已存在的资讯添加标签。 |
| `remove-label` | `{"entry":"arxiv:2505.23819","labels":["formal verification"]}` | 从指定资讯移除一个标签。 |
| `rename-label` | `{"from":"旧标签","to":"新标签"}` | 统计影响条数，应用时在事务内改名或合并。 |
| `backtest-keyword` | `{"topic":"compiler/mlir","keyword":"GPU compiler"}` | 比较已有规则和新增关键词的命中。样本不足时查询历史论文。至少 3 篇独立论文在标题或贡献句里支持该词及方向的语境要求，才可应用。 |

资讯优先使用事件 ID，也支持站内详情链接或能唯一匹配的标题。回测反映已保存样本上的规则命中，是否收录还要审核。

## 归档、内容修订和采集

- 归档使用工作台的 `/archive/add` 或调用 `src/app/manual-archive.ts` 的制稿和入库函数。沿用查重、论文版本、来源证据和草稿校验。多条链接和补充资料在归档表单中提交。
- 补齐已收录论文使用 `repair-paper-reviews`。定向修改已存条目使用 `edit-entry`。正文和摘要按 `prompts/entry-review.md` 核验。
- 采集、审计与本地入库沿用 [资讯处理流程](news-processing.md)。先检查期次、清单和审计，再决定补查或修改哪一步。
