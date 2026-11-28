# Kimi Code ACP Plugin for Cindy

A Cindy execution engine (`harnesses`) plugin that connects your locally installed **Kimi Code CLI** (`kimi acp`) to Cindy and Cindy Orca team collaboration.

## Features

- Native ACP v1 stdio relay (`kimi acp`) — zero runtime dependencies
- Automatic detection of local Kimi Code CLI version, available models, thinking levels (`low` / `high` / `max`), and permission modes (`default` / `plan` / `auto`)
- Reuses your existing local Kimi Code login (`~/.kimi-code/config.toml`)
- Clean Light/Dark adaptive settings page with one-click re-check
- **Account usage reporting** (`reportsUsage`): refreshes the local Kimi Code OAuth token when needed and reads `GET /coding/v1/usages` (5h / 7d / monthly limits + booster wallet). Accounts without a paid quota (e.g. Free) legitimately return no windows, so Cindy shows nothing for them.

## Requirements

- [Kimi Code CLI](https://moonshotai.github.io/kimi-code/) installed and logged in (`kimi login`)
- Cindy `">= 0.1.148"`
