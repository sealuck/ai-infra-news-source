# 公网部署与 LLM 配置

工作台和公开阅读站共用 `src/web/views.ts` 和 `src/web/styles.ts`。在这两个文件里修改页面和样式。SQLite 数据库用于本机采集、审核和编辑。

## 导出与本地预览

先按北京时间选定包含起止日的公开期次。用下面两个入口从同一只读模板生成静态站：

```sh
npm ci
npm run export:pages -- 2026-11-09 2026-12-02 --include-archives --include-labels
npm run preview:pages -- 2026-11-09 2026-12-02 4343 --include-archives --include-labels
```

`export:pages` 会先编译，导出完成后输出本机目录。预览默认监听 `127.0.0.1:4343`，打开 `http://127.0.0.1:4343/ai-infra-news/`。两个入口默认读取 `var/review-preview/nov23.sqlite`，可用 `--db PATH` 指定其他数据库。

导出包含当日资讯、历史资讯、按批加载的列表和论文详情直链。需要包含已归档条目或标签时，分别传入 `--include-archives` 和 `--include-labels`。公开版支持搜索和多标签筛选，公开标签为只读。编辑、评论、归档备注及采集和模型凭据留在工作台。导出从数据库的只读快照渲染页面。

如需本机动态只读服务，可运行 `npm run news -- serve-public-preview --db var/review-preview/nov23.sqlite --from 2026-11-09 --through 2026-12-02`，打开 `http://127.0.0.1:4330/inbox`。

## 更新 GitHub Pages

在本机检查导出的当日资讯、历史分页、归档标签筛选和论文详情。明确要发布时，将验证后的静态产物作为一整套更新发布仓库默认分支的 `reader/`。现有 Pages 工作流部署这个目录。只同步源码时提交到私有源码仓库。日常采集与入库脚本只更新本机。

本机保留真实 `.env`、登录信息、采集日志、数据库和临时预览。同步源码前检查暂存文件与已有历史。另需机器可读的日报 JSON 时，仍可使用 `npm run news -- export-public`。

## 选择日报评估模型

后台接受提供 OpenAI 兼容 **Chat Completions** 接口的服务，例如云端模型网关或自行部署的推理服务。配置值保留在后台。`AI_NEWS_LLM_BASE_URL` 填基础路径（通常以 `/v1` 结束），程序会追加 `/chat/completions`。公网服务用 HTTPS，本机回环接口可用 HTTP。

| 环境变量 | 用途 |
|---|---|
| `AI_NEWS_LLM_BASE_URL` | 服务基础 URL |
| `AI_NEWS_LLM_MODEL` | 服务端接受的模型 ID |
| `AI_NEWS_LLM_API_KEY` | 服务需要时填写，通过 Bearer 头发送 |
| `AI_NEWS_LLM_JSON_MODE` | 默认 `object`，服务不接受 `response_format` 时使用 `prompt` |
| `AI_NEWS_LLM_MAX_CANDIDATES` | 单次发送的候选上限，默认 64，可设 1–160 |
| `AI_NEWS_LLM_TIMEOUT_SECONDS` | 请求超时秒数，默认 120 |

复制 `.env.example` 为 `.env`、填写你自己的值，然后从已有采集清单生成评估文件。

```sh
node --env-file=.env dist/src/bin/news.js assess-daily --db var/review-preview/nov23.sqlite --file outputs/daily-manifest-2026-12-01.json --output outputs/daily-assessment-2026-12-01.json
npm run news -- publish-daily --db var/review-preview/nov23.sqlite --file outputs/daily-manifest-2026-12-01.json --assessment outputs/daily-assessment-2026-12-01.json
```

`assess-daily` 输出候选总数、实际发送数与入选数。模型收到通过筛选的公开材料片段、可用主题及近期已发布的标题，用于撰写短评和去重。它没有文件或联网工具。程序包入清单和策略哈希，并校验模型引用的证据、时间、主题和重复事件。模型只生成评估，独立执行 `publish-daily` 才入库。若需高置信度的论文单位、原文核验或全量评估，可以继续用原先的 Codex 或人工审核流程。

Windows 的 `run-daily-news.cmd` 从进程环境读取变量。设置 `AI_NEWS_LLM_BASE_URL` 和 `AI_NEWS_LLM_MODEL` 后，脚本使用可配置接口，否则沿用 Codex CLI。脚本会按原流程直接发布通过程序校验的非空评估。采用 `.env` 文件时，请使用上面的单独命令，或把变量配置到运行定时任务的后台环境。

本地列表页的「Agent 辅助检索」复用这些模型配置。使用 `node --env-file=.env dist/src/bin/news.js serve --db var/review-preview/nov23.sqlite` 启动时可读取 `.env`。后端在当前列表和筛选条件内读 SQLite，将问题和入选条目的标题、摘要发送给配置的模型，再把模型返回的候选编号匹配回本地条目。归档备注、评论、用户编辑和标签留在本地。

`.env`、`var/`、`outputs/` 和 `work/` 已被忽略。首次公开仓库前仍应核对 Git 已追踪的文件及历史，并为源代码选定许可证。
