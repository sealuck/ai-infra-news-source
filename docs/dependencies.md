# 项目依赖

本地工作台可以用已入库的资料离线浏览、筛选和编辑。联网采集需要访问所选数据源。信源扩展、资讯助手和自动日报评审需要一个可用的模型后端。

## 本地运行和构建

| 依赖 | 当前验证或锁定版本 | 用途 | 普通安装 |
| --- | --- | --- | --- |
| Node.js | 验证版本 24.14.1 | 启动工作台并提供 HTTP、网络、文件和内置 SQLite | 需要预装 |
| npm | 源码构建版本 11.11.0 | 从锁文件安装依赖，构建源码和制作安装包 | 解压安装包后无需运行 |
| `node:sqlite` | 随 Node.js | 读写本地数据库文件，执行迁移和事务 | 无独立依赖 |
| `@earendil-works/pi-agent-core` | 1.8.0 | 资讯助手的工具调用和多步任务循环 | 已打包 |
| `@earendil-works/pi-ai` | 1.8.0 | 模型适配和兼容 API 的工具调用 | 已打包 |
| `katex` | 0.19.1 | 论文详情页与资讯助手的公式渲染 | 已打包 |
| `markdown-it` | 15.0.3 | 资讯助手的 Markdown 回复渲染 | 已打包 |
| `unpdf` | 3.1.0 | 用内置的 PDF.js 提取论文首页文字，无需安装 Python 或系统 PDF 工具 | 随运行依赖安装 |
| `typescript` | 5.9.3 | 编译源码和测试 | 仅构建 |
| `@types/node` | 24.10.1 | 源码的 Node.js 类型检查。部分运行时 SDK 的依赖树也会带同一份类型包 | 无需手动安装 |
| `@stablelib/ed25519` | 2.1.1 | `standardwebhooks` 使用的传递依赖，项目在锁文件中覆盖版本 | 由依赖树安装 |

Windows 和 Linux 使用同一份安装 ZIP。启动器要求 Node.js 24.14.1 起的 24.x 版本，另需现代浏览器和可写的数据目录。从源码安装、编译和运行测试使用 npm。制作 ZIP 时，Windows 使用系统 `tar.exe`，Linux 需要 `zip`。Windows 的日报批处理入口使用系统 Windows PowerShell；可选助手开发模式在 Windows 需要 PowerShell 7，在 Linux 需要 `bubblewrap` 及可用的命名空间。

完整依赖树和校验值见 [源码锁文件](../package-lock.json)。安装包实际随附的库以包内的 `workbench-release.json` 为准，Pi 还带有多个模型供应商的传递 SDK。 [安装说明](install.md) · [可选开发模式](project-agent-tools.md#可选开发模式)

## 模型和外部数据源

| 服务 | 用途 | 账号、配置和使用限制 |
| --- | --- | --- |
| Codex CLI、DeepSeek 官方 API 或 OpenAI 兼容服务 | 信源扩展、资讯助手、自动日报评审 | 三选一，在「采集设置 → 模型后端」配置。使用 Codex 时需安装并登录本机 CLI，有可用模型额度。「DeepSeek」固定调用官方入口，默认模型为 `deepseek-flash`，开放平台按 token 计费。供应商提供独立入口的 Coding Plan 时，选择 OpenAI 兼容服务，填入套餐的 Base URL、模型 ID 和对应密钥。额度以该供应商的套餐为准。资讯助手依赖工具调用和流式响应，评审与信源扩展依赖 JSON 输出。 [模型配置](deployment.md#选择日报评估模型) · [DeepSeek 计费](https://api-docs.deepseek.com/quick_start/pricing/) |
| arXiv | 官方 RSS 发现、按日期和署名补查、论文题录和版本核验 | 公开读取。arXiv 要求旧接口（含 RSS、Atom API、OAI-PMH）每 3 秒至多发一个请求，并保持单连接。公告随美东时间发布日历变化。 [arXiv 接口规则](https://info.arxiv.org/help/api/tou.html#rate-limits) · [公告时间](https://info.arxiv.org/help/availability.html) |
| OpenAlex | 作者 ID 和代表作核验、补充作者近期论文、信源扩展的关键词复核和代表作发现 | 免费注册，在账号的 API 设置取 Key，填 `OPENALEX_API_KEY`。当前代码配置 Key 后才开启信源扩展的 OpenAlex 在线关键词复核。部分作者和代表作查找仍会尝试匿名请求。日报作者跟踪复用 arXiv RSS，OpenAlex 请求失败时可触发按署名补查。额度见下节。 [OpenAlex API 设置](https://openalex.org/settings/api) · [论文采集说明](news-processing.md) |
| GitHub REST、GitHub 项目页和 README | 采集仓库 Release 和配置允许的 PR，发现及核验相关项目和贡献者 | 公共数据可匿名访问。常规 REST 主限额为匿名每 IP 每小时 60 次，用个人 Token 通常为每小时 5,000 次。设置本机 `GITHUB_TOKEN` 可使用认证额度，项目搜索另有单独限额。 [GitHub REST 限额](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) · [搜索限额](https://docs.github.com/en/rest/search/search#rate-limit) |
| X、FxTwitter、Nitter 镜像 | 已关注账号时间线、作者公开账号和主页线索 | FxTwitter 和配置中的镜像提供公开时间线，镜像结果由 FxTwitter 按帖核验。采集覆盖受第三方可用性影响。 [信源配置](../config/queries.json) |
| ORCID 和公开个人或机构资料 | 作者核对、组织和主页补充 | 使用 ORCID 公开资料接口和公开网页。以能核对的论文署名或账号依据为准。 [作者补全实现](../src/app/watch-enrichment.ts) |
| Brave Search、DuckDuckGo、Crossref 和维基百科 | 助手联网补查，也用于寻找公开社媒资料 | 配置 `BRAVE_SEARCH_API_KEY` 使用 Brave，留空时尝试 DuckDuckGo。通用搜索请求失败时降级到 Crossref 和维基百科。Brave Search 需要账号、API Key 和付款卡，当前 Search 套餐每月有 5 美元抵扣，单价为每千次 5 美元。 [Brave Search 套餐](https://brave.com/search/api/#plans) · [开户说明](https://api-dashboard.search.brave.com/documentation/quickstart) |
| 官方博客 RSS 或 Atom | 日报采集官方技术动态 | 默认配置 OpenAI、AWS Machine Learning 和 NVIDIA Technical Blog，读取公开订阅源。 [信源配置](../config/queries.json) |
| papers.cool（Kimi 预读） | 按需获取并缓存论文预读 | 读取 papers.cool 提供的预读接口，受可达性和限流影响。项目当前无需配置 Moonshot API Key。 [预读采集实现](../src/collectors/kimi.ts) |

手动补录网页还依赖目标公开 HTTPS 站点和系统 DNS。检测到 VPN 返回的合成地址时，程序使用 Google 公共 DNS 的 HTTPS 接口补查。 [公开网页读取](../src/collectors/manual-source.ts)

### OpenAlex 免费额度

截至 2026-12-07，免费账号含 **每天 1 美元等值 API 额度**，无需绑卡，UTC 零点重置。按单一请求类型换算，约为每天 **1,000 次普通检索**或 **10,000 次列表与过滤**，每翻一页计一次请求，列表和检索混用消耗同一额度。按 ID 或 DOI 直接获取一条记录免费。无 Key 的公开请求预算为每天 0.10 美元。 [OpenAlex 定价](https://help.openalex.org/access/pricing/) · [请求成本](https://help.openalex.org/access/example-costs/)

免费 Key 一般最多 30 次请求每秒，复杂查询有更低的限额。符合规则的新账号还会对首笔 1 美元额度做分段放行，最高每 5 分钟 0.10 美元。剩余额度可在 OpenAlex 的用量页面或 `/rate-limit` 查看。 [速率上限与用量查询](https://help.openalex.org/api/authentication/#rate-limits)

## 公开发布和访问统计

| 功能 | 所需服务和配置 |
| --- | --- |
| 论文奖项更新 | 内置数据可离线使用。自动检查和手动更新只需能访问 GitHub Pages，无需模型或 API 密钥。[更新方式](commands.md#更新公共奖项库) |
| 静态阅读站 | 本地 `npm run export:pages` 生成静态文件。当前发布渠道是 GitHub Pages，需要发布仓库和 Pages 工作流的权限。访客使用浏览器打开静态站。 [发布流程](deployment.md#更新-github-pages) |
| Web Analytics 上报 | 在 Cloudflare 创建 Web Analytics 站点，填写 `CLOUDFLARE_WEB_ANALYTICS_SITE_TOKEN`。这是写入公开 HTML 的站点令牌。 [上报配置](deployment.md#查看访问统计) |
| 公开访问统计实时刷新 | 部署 Cloudflare Worker，绑定 `READER_STATS` KV 和每 5 分钟的 Cron。Worker 的私有配置包括 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_WEB_ANALYTICS_SITE_TAG`、带 `Account Analytics: Read` 权限的 `CLOUDFLARE_ANALYTICS_API_TOKEN`。导出时 `AI_NEWS_ANALYTICS_ENDPOINT` 指向公开 `/stats.json`。可用 Wrangler 或 Cloudflare 管理界面部署。当前频率每天最多 288 次计划刷新，每次成功后写入一次 KV，实际用量还包括统计页读取。 [Worker 限额](https://developers.cloudflare.com/workers/platform/limits/) · [KV 限额](https://developers.cloudflare.com/kv/platform/limits/) |

启用哪些外部服务，可以按功能在 [配置示例](../.env.example) 里逐项填写。工作台启动器和 Windows 日报脚本会读本机 `.env`。直接调用 CLI 时，可先设置环境变量，或用 `node --env-file-if-exists=.env dist/src/bin/news.js` 加载后再传入子命令。通过工作台保存的模型配置位于数据库旁的 `*.model-settings.json`。
