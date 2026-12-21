<h1 align="center">AI Infra 日报</h1>

<p align="center">编译器、算子与推理系统的技术日报</p>

<p align="center">
  <a href="https://sealuck.github.io/ai-infra-news/inbox/">在线阅读</a> ·
  <a href="https://github.com/sealuck/ai-infra-news-source/releases/latest">下载安装包</a> ·
  <a href="docs/install.md">安装指南</a> ·
  <a href="docs/README.md">项目文档</a>
</p>

---

AI Infra 日报把 arXiv 论文、GitHub 发布与合入记录、研究者的 X 技术原帖整理成中文日报。每条资讯附上来源，方便读完短评后回到论文、代码或原帖核对。

## 项目亮点

- **按研究方向发现论文**　可用感兴趣的主题或参考论文发现信源，并用历史论文检验关键词和语境词。
- **评读有具体依据**　论文详情对应原文版本，中文评读交代技术贡献、实验条件和结果边界。
- **一眼看懂作者与机构背景**　内置历年论文奖项，按已核实的身份和署名位置标注作者，按论文署名高亮重点公司及其研究部门。
- **在本地检索和归档**　支持筛选、标签和归档。配置模型后，可用资讯助手检索本地内容或补查公开来源。

## 本地安装

准备 Node.js 24.14.1 或更新的 24.x。[下载最新版](https://github.com/sealuck/ai-infra-news-source/releases/latest)中的 `ai-infra-workbench-*.zip`，解压后直接启动。也可以[从源码构建](docs/install.md#从源码构建)。

**Windows · PowerShell**

```powershell
.\install.cmd
```

**Linux · Shell**

```sh
sh ./install.sh
```

工作台会自动补采临时失败的信源。配置模型后，可按[安装指南](docs/install.md#自动补采和定时日报)开启定时日报和 GitHub Pages 同步。

<details>
<summary>从源码构建</summary>

```sh
git clone https://github.com/sealuck/ai-infra-news-source.git
cd ai-infra-news-source
npm ci
npm run build
```

构建完成后，使用上方的启动命令。

</details>

## 交给 Agent 安装

```text
请按 docs/install.md 安装并启动 AI Infra 日报。
确认 Node.js 为 24.14.1 或更新的 24.x。有安装 ZIP 时解压到新的可写目录。
从源码安装时先运行 npm ci 和 npm run build。
用当前系统的安装脚本执行 --check，再用 --port 指定可用端口启动。
升级时保留已有数据库和本机配置。
打开 /inbox 验证服务，最后告诉我访问地址和实际使用的数据库路径。
```

## 许可证

项目自有代码采用 MIT 许可证。第三方依赖和引用资料适用各自的授权条款。 [LICENSE](LICENSE) · [NOTICE](NOTICE)
