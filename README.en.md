# dsh-recent-sync

**English** | [简体中文](./README.md)

![License](https://img.shields.io/badge/license-MIT-blue.svg) ![Node](https://img.shields.io/badge/node-%3E%3D20-green.svg) ![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)

A zero-dependency plugin for **DeepSeek Harness (DSH) + `dsh-world`** providing cross-window slim memory sync, cross-day keyword recall, and staggered daytime auto-wakeups with strict per-world isolation.

## Key Features

1. **Cross-Window Slim Sync**: When other sessions in the same world receive new turns, filters out filler replies, collapses oversized code blocks, and injects up to 16 recent turns incrementally into the active session.
2. **Cross-Day Keyword Recall**: Extracts topic keywords from the current message, scans the world's full conversation logs and diaries, and recalls the top 4 relevant past snippets. Also registers a `recall_memory` tool for on-demand lookup.
3. **Staggered Daytime Wakeup & Diary Watermark**: Auto-discovers worlds with `bridge: true` under `DSH_HOME/worlds/`, schedules staggered wakeups only between `09:00–23:00` (avoiding overnight token burn), and nudges the agent to summarize into the daily diary once 30+ meaningful turns accumulate.

## Installation

```bash
dsh plugin --profile desktop add "github:Macumes/dsh-recent-sync#main"
```

Restart **DeepSeek Harness** once after installing. Enable `bridge: true` in your world config in `cordis.patch.yml` if you want automatic daytime wakeups.

## License

MIT
