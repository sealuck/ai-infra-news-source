# 公网部署与 LLM 配置

工作台和公开阅读站共用 `src/web/views.ts` 和 `src/web/styles.ts`。在这两个文件里修改页面和样式。SQLite 数据库用于本机采集、审核和编辑。

## 导出与本地预览

先按北京时间选定包含起止日的公开期次。用下面两个入口从同一只读模板生成静态站：

```sh
npm ci
npm run export:pages -- 2026-11-09 2026-12-02 --include-archives --include-labels
npm run preview:pages -- 2026-11-09 2026-12-02 4343 --include-archives --include-labels
```

`export:pages` 会先编译，导出完成后输出本机目录。预览默认监听 `127.0.0.1:4343`，打开 `http://127.0.0.1:4343/ai-infra-news/`。两个入口默认读取工作台的数据库，可用 `--db PATH` 指定其他数据库。

导出包含当日资讯、历史资讯、按批加载的列表和论文详情直链。需要包含已归档条目或标签时，分别传入 `--include-archives` 和 `--include-labels`。公开版支持搜索和多标签筛选，公开标签为只读。编辑、评论、归档备注及采集和模型凭据留在工作台。导出从数据库的只读快照渲染页面。

如需本机动态只读服务，可运行 `npm run news -- serve-public-preview --from 2026-11-09 --through 2026-12-02`，打开 `http://127.0.0.1:4330/inbox`。

## 更新 GitHub Pages

站点导出同时生成 `data/awards/manifest.json`、各年度 JSON 和 `highlights.json`。发布前确认维护者的 `config/paper-awards.json` 和 `config/paper-credit-highlights.json` 是经审核的版本。公共数据文件只包含奖项、公开来源、作者及其匹配 ID、机构名单和显示名。生成器不读取用户覆盖文件或更新缓存。将清单与数据一起部署，保留原始字节，避免换行转换造成哈希不符。只更新本机目录不会自动发布。

在本机检查导出的当日资讯、历史分页、归档标签筛选和论文详情。明确要发布时，将验证后的静态产物作为一整套更新发布仓库默认分支的 `reader/`。现有 Pages 工作流部署这个目录。源码改动提交到 [AI Infra 日报源码仓库](https://github.com/sealuck/ai-infra-news-source)。日常采集与入库脚本只更新本机。

本机保留真实 `.env`、登录信息、采集日志、数据库和临时预览。同步源码前检查暂存文件与已有历史。另需机器可读的日报 JSON 时，仍可使用 `npm run news -- export-public`。

### 查看访问统计

在 [Cloudflare Web Analytics](https://developers.cloudflare.com/web-analytics/get-started/) 添加 `sealuck.github.io`，从 Manage site 提供的 HTML 片段复制 `data-cf-beacon` 里的站点 `token`，填入本地 `.env` 的 `CLOUDFLARE_WEB_ANALYTICS_SITE_TOKEN`。站点令牌会进入公开 HTML。Cloudflare 账户的 API Token 应留在账户配置中。

`npm run export:pages` 在配置后为公开列表和详情页写入统计脚本。`preview:pages` 和本地工作台始终关闭统计。发布后，在 Cloudflare 看板选择日期查看访问次数（Visits）和浏览量（Page views）。使用上报路径 `/ai-infra-news/events/arxiv-…/` 筛选论文详情，按浏览量看热门论文。列表增量加载和仅更新浏览器地址的交互不另计为浏览新页面。

公开阅读站页脚的「访问统计」显示最近 7 天的统计。使用 [Cloudflare Wrangler](https://developers.cloudflare.com/workers/wrangler/commands/workers/) 和 `scripts/wrangler.analytics.toml` 部署 Worker。该配置绑定一个 KV 命名空间，并每 5 分钟查询一次 Analytics。通过 Worker Secrets 配置以下三个值。

- `CLOUDFLARE_ANALYTICS_API_TOKEN` 使用该站所在账号的 **Account Analytics: Read** 令牌。
- `CLOUDFLARE_ACCOUNT_ID` 是该站所在账号的 ID。
- `CLOUDFLARE_WEB_ANALYTICS_SITE_TAG` 来自 Web Analytics 看板 URL 中的 `siteTag`。

在本机 `.env` 将 `AI_NEWS_ANALYTICS_ENDPOINT` 设为 Worker 的公开 HTTPS `/stats.json` 地址，再导出并发布一次公开版。公开统计页随页面提供上次成功取得的快照。导出时优先读取 Worker，失败时尝试直接读取 Cloudflare，再回退到本机上次成功导出的快照。统计页打开时请求最新数据，保持打开时每 5 分钟刷新。刷新失败时，页面继续显示已有数字及其更新时间。统计后续更新与整站发布独立。缺少端点配置时，导出继续使用本机 `.env` 中的 Analytics 配置生成静态快照。对外返回的内容只有汇总数值和论文路径。

本地可以通过 `--analytics-snapshot PATH` 验证统计页面，文件结构为 `{"updatedAt":"ISO 时间","daily":[{"date":"YYYY-MM-DD","visits":0,"views":0}],"papers":[{"path":"/ai-infra-news/events/arxiv-2611.41077/","views":0}]}`。`daily` 必须包含 7 个不同的日期。

## 选择日报评估模型

本机工作台在「采集设置 → 模型后端」提供配置。选择供应商，填写所需字段，可先测试连接再保存。测试只发送一条 JSON 测试指令。页面保存的配置对使用同一数据库的日报和工作台生效。密钥随设置保存在数据库旁的本地设置文件中，页面不会回显密钥。

未保存页面设置时，Windows 日报脚本从本机 `.env` 或进程环境读取模型配置。默认使用 Codex CLI。设置 `AI_NEWS_LLM_PROVIDER=deepseek` 和 `DEEPSEEK_API_KEY`，即可使用 DeepSeek 官方 API，默认模型为 `deepseek-flash`。

其他服务使用 `AI_NEWS_LLM_PROVIDER=openai-compatible`。将供应商给出的模型 ID、套餐 Base URL 和对应密钥填入配置。Base URL 保留套餐路径，例如 `/coding/v1`，末尾的 `/chat/completions` 由程序追加。此方式适用于开放 Chat Completions API 且套餐允许此类调用的 Coding Plan。继续支持已有的模型和 URL 配置。

| 环境变量 | 用途 |
|---|---|
| `AI_NEWS_LLM_PROVIDER` | `codex`、`deepseek` 或 `openai-compatible` |
| `AI_NEWS_LLM_BASE_URL` | 兼容服务的基础 URL。使用 HTTPS，回环服务可用 HTTP |
| `AI_NEWS_LLM_MODEL` | 服务接受的模型 ID |
| `AI_NEWS_LLM_API_KEY` | 通用 API 密钥 |
| `AI_NEWS_LLM_API_KEY_ENV` | 可选。引用供应商环境变量，例如 `MY_PROVIDER_CODING_PLAN_KEY` |
| `AI_NEWS_LLM_JSON_MODE` | 默认 `object`，服务不支持 `response_format` 时可用 `prompt` |
| `AI_NEWS_LLM_MAX_CANDIDATES` | 每批评估的目标候选数，默认 8，可设 1–160。同一事件的证据可超过该批目标，所有批次都会评估 |
| `AI_NEWS_LLM_TIMEOUT_SECONDS` | 请求超时秒数，默认 120 |

复制 `.env.example` 为 `.env`、填写你自己的值，然后从已有采集清单生成评估文件。

```sh
node --env-file=.env dist/src/bin/news.js assess-daily --file outputs/daily-manifest-2026-12-01.json --output outputs/daily-assessment-2026-12-01.json
npm run news -- publish-daily --file outputs/daily-manifest-2026-12-01.json --assessment outputs/daily-assessment-2026-12-01.json
```

`assess-daily` 输出候选总数、实际发送数与入选数。模型收到通过筛选的公开材料片段、可用主题及近期已发布的标题，用于撰写短评和去重。它没有文件或联网工具。程序包入清单和策略哈希，并校验模型引用的证据、时间、主题和重复事件。模型只生成评估，独立执行 `publish-daily` 才入库。若需高置信度的论文单位、原文核验或全量评估，可以继续用原先的 Codex 或人工审核流程。

可用 `node --env-file-if-exists=.env dist/src/bin/news.js model-backend` 检查日报将使用哪种后端。命令只输出后端名称。

本地「资讯助手」复用这些模型配置。普通模式可以检索、归档、关注作者、调整资讯标签和回测关键词，使用原有 Node 环境即可启动。后端会接收请求和工具返回的相关内容。启动时可用 `node --env-file-if-exists=.env dist/src/bin/news.js serve` 读取 `.env`。改代码和测试使用 [可选开发模式](project-agent-tools.md#可选开发模式)。

`.env`、`var/`、`outputs/` 和 `work/` 已被忽略。首次公开源码仓库前仍应核对 Git 已追踪的文件及历史。源码采用 MIT 许可证。 [LICENSE](../LICENSE) · [NOTICE](../NOTICE)
