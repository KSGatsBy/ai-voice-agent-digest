# AI 语音 Agent 前沿资讯看板 (`ai-voice-agent-digest`)

🔗 **在线预览 Live Demo**：https://ksgatsby.github.io/ai-voice-agent-digest/

单文件、零依赖、可离线运行的 **AI 语音与 Voice Agent 行业情报看板**，聚焦 ASR、VAD、口语清洗、端侧语音、TTS 音色克隆与 Voice Agent 竞品动态。

## 核心特性

- **双栏工作台布局**：左侧固定导航与期次归档（按月份列出全部日报与周报期次，一键切换），右侧为杂志式精读主区；移动端自动折叠为抽屉菜单。
- **日报 / 周报双模式**：
  - **日报模式**：支持上下期步进、按月归档快选、空日期透明提示与「今日速览 + Simeji 行动建议」折叠卡。
  - **周报模式**：兼容静态深度周报与自然周动态聚合，提供三维趋势研判与行动建议。
- **多维度筛选与检索**：支持按内容板块（全部总览 / 核心要闻 / 竞品动态 / 分主题 / 开源与新品）、产品视角（体验提升 / 技术迭代 / 场景拓展）及全局关键词实时过滤。
- **一键导出与提示词管理**：支持复制结构化 Markdown 简报（兼容微信、飞书、Telegram），内置系统 Prompt 查看、编辑与本地持久化存储。
- **浅色 / 深色主题**：支持主题切换并自动保存偏好至 `localStorage`。

## 使用方式

直接用浏览器打开 [ai_builder_digest_dashboard.html](./ai_builder_digest_dashboard.html) 或 [index.html](./index.html) 即可使用，无需构建或启动后端。

## 目录结构

```text
.
├── ai_builder_digest_dashboard.html   # 看板主文件（单文件完整应用）
├── index.html                         # 入口跳转页（便于 GitHub Pages 访问）
└── README.md                          # 项目说明
```
