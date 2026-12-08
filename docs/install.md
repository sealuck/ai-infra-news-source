# 安装 AI Infra 本地工作台

下载与系统架构相符的 Node.js 24，版本从 24.14.1 起。SQLite 随 Node.js 提供。

解压 `ai-infra-workbench-0.1.0.zip` 到可写目录，例如自己的文档目录。Windows 和 Linux 使用同一个 ZIP。

0.1.0 的 ZIP 约 24 MB，解压约 85 MB。这个体积包含工作台和全部运行依赖，Node.js 以及日后采集的数据单独占用空间。

| 系统 | 启动 |
| --- | --- |
| Windows | 双击解压目录中的 `install.cmd`。也可以在这个目录执行 `.\install.cmd`。 |
| Linux | 在解压目录执行 `sh ./install.sh`。 |

第一次启动时，安装脚本显示推荐端口。按回车采用推荐值，也可输入其他端口。脚本会检查占用情况，保存确认的端口，并打印固定入口。保持终端运行，按 Ctrl+C 关闭。安装包可以离线解压并启动，默认会使用 `var/news.sqlite`。

Windows 首次完成设置后会创建桌面快捷方式「AI Infra 工作台」。双击快捷方式，或在 PowerShell 中运行 `.\install.cmd --open`，可以后台启动工作台并打开浏览器。同一个工作台已运行时会直接打开。Linux 可运行 `sh ./install.sh --open`。

已保存的端口被其他程序占用时，交互启动会提示输入新端口。也可主动传入 `--choose-port` 修改设置。脚本或服务启动时可传入 `--port 4318` 指定本次端口。

## 本地数据和模型

从「采集设置 → 信源扩展」填写兴趣或参考论文。论文可填写完整标题、arXiv 链接或编号，每行一篇。已配置的模型会推荐项目、作者、论文方向和关键词，并从 [arXiv 官方分类](https://arxiv.org/category_taxonomy) 中推荐 RSS 板块。工作台抽取上月历史目录或投稿记录，另行验证当前 RSS。可增删建议项，点击「应用勾选项」后补充采集范围。新作者需核对 X 账号后加入关注。

- 新安装的数据库从空白开始。已有数据库需要迁移时，先关闭旧工作台，再把数据库文件复制到新目录，或用启动命令的 `--db` 参数指向已有数据库。升级前保留一份数据库备份。
- 工作台的采集设置会保存到本机。联网采集需要能访问对应来源。使用资讯助手时，在「采集设置 → 模型后端」配置 Codex、DeepSeek 或兼容 API。选择 Codex 时需要本机已安装并登录 Codex CLI。
- 模型设置保存在数据库旁边的 `*.model-settings.json`。该文件可能含密钥，请留在本机。

## 从源码构建

`npm ci` 安装源码依赖，`npm run build` 编译。之后可以用同一个启动脚本，或运行项目的其他 npm 命令。Windows PowerShell 中也可使用 `npm.cmd`。

`npm run package:workbench` 在 `var/install-release` 生成 ZIP。构建安装包需要 npm 和已安装的源码依赖。Linux 构建机器另外需要 `zip` 命令。

编辑代码和运行测试使用源码目录的开发模式。Windows 的可选开发模式需要 PowerShell 7，Linux 的可选开发模式需要 bubblewrap。具体命令见项目源码的《项目工具》文档。
