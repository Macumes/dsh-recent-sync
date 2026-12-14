# dsh-recent-sync

[English](./README.en.md) | **简体中文**

![License](https://img.shields.io/badge/license-MIT-blue.svg) ![Node](https://img.shields.io/badge/node-%3E%3D20-green.svg) ![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)

给 **DeepSeek Harness (DSH) + `dsh-world`** 用的跨窗口记忆同步、跨天关键词召回与错峰定时唤醒插件（严格按世界隔离，绝不串世界）。

## 核心功能

1. **跨窗口瘦身同步**：同世界的其他会话窗口产生新对话时，自动过滤水句、折叠大段代码块并控长，把最近最多 16 条增量同步注入当前窗口，告别「换个窗口就失忆」。
2. **跨天关键词历史召回**：按当前话题自动提取关键词，扫描本世界全部历史对话与日记，召回最相关的 4 条旧记忆；同时向模型注册 `recall_memory` 主动检索工具。
3. **白天错峰定时唤醒 + 日记水位提醒**：自动发现 `DSH_HOME/worlds/` 下所有启用了 `bridge: true` 的世界，仅在白天 09:00–23:00 按奇偶小时错峰唤醒（避免半夜烧 token），当未归档有效对话攒够 30 条时自动提醒沉淀进日记。

## 安装方式

```bash
dsh plugin --profile desktop add "github:Macumes/dsh-recent-sync#main"
```

安装完成后重启一次 **DeepSeek Harness** 即可生效。需要定时唤醒的世界请在 `cordis.patch.yml` 中开启 `bridge: true`。

## License

MIT
