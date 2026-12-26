# 安装 AI Infra 本地工作台

下载与系统架构相符的 Node.js 24，版本从 24.14.1 起。SQLite 随 Node.js 提供。安装后运行 `node --version` 确认终端能找到 Node。 [Node.js 下载](https://nodejs.org/)

解压 `ai-infra-workbench-0.1.4.zip` 到可写目录，例如自己的文档目录。Windows 和 Linux 使用同一个 ZIP。

安装包包含工作台、运行依赖、Windows 日报脚本、历年论文奖项目录及公司署名高亮规则。包内 `workbench-release.json` 记录奖项目录的覆盖范围及配置文件的 SHA-256 校验值。

每月首次启动时工作台会在后台检查公共奖项库。可在「采集设置 → 论文奖项」关闭检查或手动更新，也可在解压目录运行 `npm run awards:update`。升级时如有本地补充，请一并迁移 `var/overrides/`。

| 系统 | 启动 |
| --- | --- |
| Windows | 双击解压目录中的 `install.cmd`。也可以在这个目录执行 `.\install.cmd`。 |
| Linux | 在解压目录执行 `sh ./install.sh`。 |

第一次启动时，安装脚本显示推荐端口。按回车采用推荐值，也可输入其他端口。脚本会检查占用情况，将确认的端口和数据库路径保存到 `var/workbench-launch.json`，并打印固定入口。保持终端运行，按 Ctrl+C 关闭。安装包可以离线解压并启动，全新安装默认使用 `var/news.sqlite`。

Windows 首次完成设置后会创建桌面快捷方式「AI Infra 工作台」。双击快捷方式，或在 PowerShell 中运行 `.\install.cmd --open`，可以后台启动工作台并打开浏览器。同一个工作台已运行时会直接打开。Linux 可运行 `sh ./install.sh --open`。

已保存的端口被其他程序占用时，交互启动会提示输入新端口。也可主动传入 `--choose-port` 修改设置。脚本或服务启动时可传入 `--port 4318` 指定本次端口。

Windows 可运行 `.\install.cmd --check`，Linux 可运行 `sh ./install.sh --check`，检查安装包内的奖项目录和高亮配置是否能由工作台加载。检查无需联网，也无需启动服务。

## 本地数据和模型

- 新安装的数据库从空白开始。升级时先关闭旧工作台，备份数据库，再将新版解压到新目录。在安装命令后加 `--choose-port --db "旧库的完整路径"`，确认端口后保存此路径。如果自定义过奖项目录或高亮规则，先备份原配置，再与新版配置合并。
- 运行 `node dist/src/bin/news.js workbench-location` 可查看日报和工作台使用的数据库及端口。没有保存启动配置、目录中只有旧版 `var/review-preview/nov23.sqlite` 时会沿用旧库。两份库同时存在且未指定路径，或已保存的库找不到时，启动器会提示确认路径。
- 工作台的采集设置会保存到本机。联网采集需要能访问对应来源。使用资讯助手时，在「采集设置 → 模型后端」配置 Codex、DeepSeek 或兼容 API。选择 Codex 时需要本机已安装并登录 Codex CLI。
- 使用 DeepSeek Coding Plan 时，选择「OpenAI 兼容服务」，填入套餐提供的 Base URL、模型和密钥。 [模型后端配置](deployment.md#选择日报评估模型)
- 给新奖项核对作者或启用信源扩展的 OpenAlex 在线验证时，可将 `.env.example` 复制为 `.env`，再设置 `OPENALEX_API_KEY`。展示随包奖项可直接使用本地数据。 [环境变量模板](../.env.example) · [OpenAlex API 设置](https://openalex.org/settings/api)
- 模型设置保存在数据库旁边的 `*.model-settings.json`。该文件可能含密钥，请留在本机。

启动后可在工作台添加关注对象、仓库或论文方向。Windows 可双击 `run-daily-news.cmd` 生成日报，安装版直接使用预编译文件。 [工作台使用指南](workbench.md) · [运行日报](news-processing.md#手动运行日报)

## 自动补采和定时日报

工作台会自动重试临时失败的信源，重启后继续处理未完成的任务。开启自动日报后，首轮采集完成就开始评审。工作台或后台补采程序每次存入当天的新内容都会立即通知评审，上一批还在处理时会排队接着评审。首轮没有入选资讯时，第一批通过评审的内容会生成当天日报。已有日报时，通过的条目追加到本期，保留原有内容、归档和标签。开启公开同步后，同日补录也会重新发布。跨日补回的内容参加下一期评审。

先在「采集设置」确认信源和模型。定时生成日报可能消耗模型额度，默认关闭。在解压目录执行以下命令，Windows PowerShell 可将 `npm` 换成 `npm.cmd`。

| 命令 | 作用 |
| --- | --- |
| `npm run daily:setup` | 查看当前数据库使用的调度配置和发布目标 |
| `npm run daily:setup -- local` | 每天自动生成本地日报，关闭公开同步 |
| `npm run daily:setup -- off` | 关闭定时生成和公开同步，保留信源自动补采 |

保持工作台运行。每天北京时间 13:40 开始采集，评审没有固定时间。当天晚启动会补执行未完成的任务。单独运行 `npm run daily:run` 可执行一次当日任务，13:40 前返回 `waiting`。使用自定义数据库时，在命令参数末尾指定 `--db "数据库路径"`，例如 `npm run daily:setup -- local --db "D:/news.sqlite"`。

## 将日报同步到自己的 GitHub Pages

1. 安装 Git，并确保本机有权限推送自己的公开仓库 `ai-infra-news`。创建仓库时使用 `main` 分支。已有正常部署的工作台公开站可直接跳到第 3 步。
2. 在仓库的 Settings → Pages 中选择 GitHub Actions。把安装包里的 `examples/pages.yml` 提交到该仓库的 `.github/workflows/pages.yml`，首次发布前让 `reader/` 保持空白。
3. 在本机解压目录运行 `npm run daily:setup -- pages 用户名 YYYY-MM-DD`。替换为自己的 GitHub 用户名和公开日报起始日期。该命令会开启定时生成和公开同步，新配置默认不公开归档和标签。切换到其他账号时也会关闭这两项。
4. 当天日报生成并同步后，访问 `https://用户名.github.io/ai-infra-news/inbox/`。发布失败时，工作台会在十分钟后重试。再次运行 `npm run daily:setup` 可核对目标。切换回 local 或 off 会移除发布设置，已经公开的页面会保留。

## 从源码构建

`npm ci` 安装源码依赖，`npm run build` 编译。之后可以用同一个启动脚本，或运行项目的其他 npm 命令。Windows PowerShell 中也可使用 `npm.cmd`。

`npm run package:workbench` 在 `var/install-release` 生成 ZIP。构建安装包需要 npm 和已安装的源码依赖。Linux 构建机器另外需要 `zip` 命令。

源码目录可直接用 `npm test` 运行测试。若要在网页资讯助手中修改代码，可启用开发模式，Windows 需要 PowerShell 7，Linux 需要 bubblewrap。 [命令参考](commands.md) · [可选开发模式](project-agent-tools.md#可选开发模式)
