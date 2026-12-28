# Changelog

## v1.0.3 (`agy-family` protocol `v0.7.30`)

### Fixed
- **Activation Gate Panel Form Rendering**: Fixed `TeamActivationGate` passing `content` (instead of `children`) to `Panel` and mounted its `CustomScrollbar` (`view-pane`) inside `viewport-stage` so both credential inputs and activation controls render properly inside the auxiliary panel and overlay popover.

## v1.0.2 (`agy-family` protocol `v0.7.30`)

### Added
- **Private GitHub Repository Token Auto-Updater**: `plugin-updater.mjs` and `catalog.mjs` now support private `zfshuai2026/agy_usage_control` update checks (`api.github.com` Contents API with `Bearer` token), memory-only Git Basic auth headers (`GIT_CONFIG_COUNT`) on staged Git fast-forward updates, and private Release asset / `zipball` downloads with automatic secret scrubbing.
- **Mandatory Dual-Key Team Activation Gate**:
  - Added full-panel `TeamActivationGate` lock screen, floating capsule `待激活团队配置` lock badge, `PreInvocation` 0-token chat interception until both **① Team Stats Board Invite Key (`agyfam://join?...`)** and **② Team Private Repo GitHub Token** are verified, plus `scripts/team-setup.mjs` CLI one-command onboarding helper.

## v1.0.1 (`agy-family` protocol `v0.7.30`)

### Updated
- **Synced Upstream `agy-family` `v0.7.29` & `v0.7.30`**:
  - Deduplicated repeated lock notices across processes (`#71`).
  - Synced visible pause scope/expiry in Admin & mobile lock details (`#67`, D1 migration `0027_member_lock_pool.sql`).
  - Added explicit device quota-activity timestamps (`#68`, D1 migration `0026_device_activity.sql`), weekly forecast helper, and exact retry recognition for retained historical totals (`#70`).

## v1.0.0 (`agy-family` protocol `v0.7.28`)

### Added
- **Unified Monorepo Architecture (`agy-usage-control`)**: 100% lossless integration of `antigravity-usage-monitor` (`v1.6.6`) and `agy-family` (`v0.7.28`, including `packages/core`, `packages/cli`, `packages/server-core`, `packages/server-node` Docker + SQLite, and `packages/worker` Cloudflare Workers + D1 migrations `0001..0025`) with zero third-party npm dependencies.
- **Native Plugin Hook & Unified `statusLine` Bridge**:
  - Root `hooks.json` and `scripts/plugin-hook.mjs` mounting `PreInvocation` (`/family` 0-token slash commands and dual-pool `auto-lock` enforcement) and `Stop` (delta usage bucket sync) with automatic deduplication against standalone `~/.gemini/config/hooks.json` entries.
  - Unified `statusLine` dispatcher feeding official CLI stdin payloads to `packages/cli/src/statusline-tap-bridge.mjs` before rendering the terminal ANSI status bar.
- **Team Shared Board Tab & `team_quota` Capsule Slot**:
  - Added 5th panel tab **「团队看板 (Team)」** (`FamilyView.js` + `/api/family`) displaying dual-pool Gemini/Claude shared subscription remaining quotas, personal quota progress, member leaderboard, invite join flow, and 60s one-time passwordless web login (`agt_...`).
  - Added optional `team_quota` metric slot for both topbar/composer floating capsules and CLI `statusLine`.
- **Config-Driven GitHub Silent Material Sync (`sync/`)**:
  - Added `pull-only` (`git ls-remote` lightweight polling) and `bi-directional` (debounced file watch `pull --rebase` -> `commit` -> `push`) directory sync running asynchronously in the background daemon with 0 token cost.
  - Enforced 15s subprocess timeouts, silent offline/proxy exponential backoff, automatic inheritance of the plugin's Network Proxy (`127.0.0.1:10808`), isolated `0600` PAT storage, and zero-data-loss conflict backup branches (`conflict-backup/<host>-<timestamp>`) with panel & capsule conflict indicators.

### Security & Engineering Safeguards
- **Updater Self-Overwrite Protection**: Replaced upstream fallback repository URLs with configurable `pluginUpdateRepo` (default `zfshuai2026/agy_usage_control`; clearing disables overwrite updates).
- **Physically Independent Dual Scanners**: Preserved separate `READONLY` SQLite/Protobuf conversation scanners for local telemetry and `agy-family` tamper-evident odometer/watermark accounting.
