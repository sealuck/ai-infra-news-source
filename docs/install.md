# 安装 AI Infra 本地工作台

下载与系统架构相符的 Node.js 24，版本从 24.14.1 起。SQLite 随 Node.js 提供。安装后运行 `node --version` 确认终端能找到 Node。 [Node.js 下载](https://nodejs.org/)

解压 `ai-infra-workbench-0.1.2.zip` 到可写目录，例如自己的文档目录。Windows 和 Linux 使用同一个 ZIP。

安装包包含工作台、运行依赖、历年论文奖项目录及公司署名高亮规则。包内 `workbench-release.json` 记录奖项目录的覆盖范围及配置文件的 SHA-256 校验值。

| 系统 | 启动 |
| --- | --- |
| Windows | 双击解压目录中的 `install.cmd`。也可以在这个目录执行 `.\install.cmd`。 |
| Linux | 在解压目录执行 `sh ./install.sh`。 |

第一次启动时，安装脚本显示推荐端口。按回车采用推荐值，也可输入其他端口。脚本会检查占用情况，保存确认的端口，并打印固定入口。保持终端运行，按 Ctrl+C 关闭。安装包可以离线解压并启动，默认会使用 `var/news.sqlite`。

Windows 首次完成设置后会创建桌面快捷方式「AI Infra 工作台」。双击快捷方式，或在 PowerShell 中运行 `.\install.cmd --open`，可以后台启动工作台并打开浏览器。同一个工作台已运行时会直接打开。Linux 可运行 `sh ./install.sh --open`。

已保存的端口被其他程序占用时，交互启动会提示输入新端口。也可主动传入 `--choose-port` 修改设置。脚本或服务启动时可传入 `--port 4318` 指定本次端口。

Windows 可运行 `.\install.cmd --check`，Linux 可运行 `sh ./install.sh --check`，检查安装包内的奖项目录和高亮配置是否能由工作台加载。检查无需联网，也无需启动服务。

## 本地数据和模型

- 新安装的数据库从空白开始。升级时先关闭旧工作台，备份数据库，再将新版解压到新目录并在启动时用 `--db` 指向原数据库。如果自定义过奖项目录或高亮规则，先备份原配置，再与新版配置合并。
- 工作台的采集设置会保存到本机。联网采集需要能访问对应来源。使用资讯助手时，在「采集设置 → 模型后端」配置 Codex、DeepSeek 或兼容 API。选择 Codex 时需要本机已安装并登录 Codex CLI。
- 使用 DeepSeek Coding Plan 时，选择「OpenAI 兼容服务」，填入套餐提供的 Base URL、模型和密钥。 [模型后端配置](deployment.md#选择日报评估模型)
- 给新奖项核对作者或启用信源扩展的 OpenAlex 在线验证时，可将 `.env.example` 复制为 `.env`，再设置 `OPENALEX_API_KEY`。展示随包奖项可直接使用本地数据。 [环境变量模板](../.env.example) · [OpenAlex API 设置](https://openalex.org/settings/api)
- 模型设置保存在数据库旁边的 `*.model-settings.json`。该文件可能含密钥，请留在本机。

启动后可在工作台添加关注对象、仓库或论文方向。 [工作台使用指南](workbench.md)

## 从源码构建

`npm ci` 安装源码依赖，`npm run build` 编译。之后可以用同一个启动脚本，或运行项目的其他 npm 命令。Windows PowerShell 中也可使用 `npm.cmd`。

`npm run package:workbench` 在 `var/install-release` 生成 ZIP。构建安装包需要 npm 和已安装的源码依赖。Linux 构建机器另外需要 `zip` 命令。

源码目录可直接用 `npm test` 运行测试。若要在网页资讯助手中修改代码，可启用开发模式，Windows 需要 PowerShell 7，Linux 需要 bubblewrap。 [命令参考](commands.md) · [可选开发模式](project-agent-tools.md#可选开发模式)
