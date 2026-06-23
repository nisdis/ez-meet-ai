# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A fork of [Craig](https://craig.chat/) (multi-track Discord voice recorder) extended with AI transcription/summary integration via two external services this repo expects to be reachable: `meetpod:3000` (STT + AI summary) and `pandora-cooking-server:3004` (cook output). See [apps/bot/src/modules/recorder/recording.ts](apps/bot/src/modules/recorder/recording.ts) `getStream` / `getTranscript` for the integration points.

## Repo layout

Yarn 1 monorepo (`packageManager: yarn@1.22.22`). Workspaces:

- [apps/bot](apps/bot/) — Discord bot. Built on the [Dexare](https://www.npmjs.com/package/dexare) framework wrapping Eris; slash commands via `slash-create`. Recording engine lives in [apps/bot/src/modules/recorder/](apps/bot/src/modules/recorder/) (Opus decoder + custom Ogg writer + websocket-driven webapp recorder).
- [apps/dashboard](apps/dashboard/) — Next.js 12 user dashboard (Patreon/Google/Dropbox/Microsoft OAuth, Drive upload settings).
- [apps/download](apps/download/) — Fastify API + a Rollup-bundled Preact download page served from `dist/`. Build is two-step (`build:api` → tsc, `build:page` → rollup).
- [apps/tasks](apps/tasks/) — Background jobs (cleanDownloads, cleanRecordings, refreshPatrons) + a tRPC server consumed by the bot. Single-job invocation: `yarn run-job <jobName>`.
- [apps/speech-service](apps/speech-service/) — Standalone Express service for transcription. **Not** part of the workspace `build`/`lint` aggregate (only has `dev:server`/`start:server` scripts); operate it directly from its directory. Talks to S3-compatible storage (Wasabi) and Salad for transcription.

[prisma/schema.prisma](prisma/schema.prisma) is the single source of truth for the Postgres schema, shared by bot/dashboard/tasks via `prisma:generate` in each workspace pointing at `../../prisma/schema.prisma`.

[cook/](cook/) is a separate C/shell toolchain — **not Node**. It contains:
- Native Ogg/Opus utilities: `oggcorrect`, `oggtracks`, `oggduration`, `oggmultiplexer`, `oggstender`, `extnotes`, `wavduration` — built by [scripts/buildCook.sh](scripts/buildCook.sh) (`gcc -O3` per `.c`).
- The [cook.sh](cook.sh) pipeline that the cooking server invokes per recording, producing flac/opus/mp3/wav/aac/oggflac/vorbis/heaac/ra/copy outputs in zip/mix/aupzip containers. Self-extractor variants (`wavsfx*`, `powersfx*`) bundle a static ffmpeg + a vendored Info-ZIP unzipsfx (see [cook/windows/Makefile](cook/windows/Makefile) and [cook/windows/unzip/](cook/windows/unzip/)).
- [recinfo.js](cook/recinfo.js) / [userinfo.js](cook/userinfo.js) — Node helpers the shell pipeline shells out to for sidecar `.ogg.info` / `.ogg.users` JSON.

## Common commands

Run from repo root unless noted.

```sh
yarn install                # bootstrap all workspaces
yarn prisma:generate        # generate Prisma client into bot/dashboard/tasks
yarn prisma:dev             # run a dev migration
yarn prisma:deploy          # apply migrations (used by install.sh)

yarn build                  # tsc/next/rollup build across all workspaces
yarn lint                   # eslint across all workspaces (snazzah preset)
yarn lint:fix
yarn lint:monorepo          # manypkg check (cross-workspace package consistency)
yarn test                   # runs `test` in each workspace — note: no workspace currently defines a test script

yarn sync                   # push slash commands to ALL guilds (production)
yarn sync:dev               # push slash commands to DEVELOPMENT_GUILD_ID only

yarn run-job <jobName>      # one-shot tasks job (e.g. cleanRecordings)
yarn entitlement            # tsx scripts/manageEntitlements.ts
```

Per-app (run inside the app dir):

```sh
# apps/bot
yarn start                  # dotenv -e ../../.env then node dist/index.js
yarn start:sharding         # sharded entrypoint

# apps/dashboard
yarn dev                    # next dev
yarn start                  # next start (after build)

# apps/download
yarn pm2 / yarn pm2:prod    # start under pm2 from pm2.json
```

There is **no test runner** wired in; `yarn test` is a no-op today.

## Environment & install

- **Linux only** (Ubuntu 22.04 / Kubuntu 23.10 verified). `install.sh` is opinionated and assumes `apt`, `pm2`, `nvm`, Postgres, Redis. The `container=docker` env var changes its behavior.
- `dotenv -e ../../.env` is hardcoded into bot/tasks `start` scripts — the `.env` lives at the **repo root**, not per-app. App-specific config is layered via `node-config` ([apps/bot/config/_default.js](apps/bot/config/_default.js), [apps/tasks/config/_default.js](apps/tasks/config/_default.js)). Be careful when editing those defaults — they affect production reward tiers, kitchen URL, recording paths, etc.
- [docker-compose.yml](docker-compose.yml) wires five services: `db` (postgres:14), `redis`, `craig` (image `craig-local:v2.1`, runs all four Node apps via `install.sh` + pm2), `pandora-cooking-server` (`craig-cook-local:v2.1`), `meetpod` (`meetpod-local:v1.2`). Recording bucket is mounted at `/app/bucket` (host: `/mnt/shared-store/mpx-recordings`); raw recordings at `/app/rec` (host: `/tmp/craig`). The bot reads from `/app/rec/<recID>*` and copies into `/app/bucket/` to hand off to meetpod.
- Slash commands do not appear in Discord until `yarn sync` (or `yarn sync:dev` for the dev guild) is run after a deploy.

## Style

- TypeScript strict mode, `target: es2020`, `module: commonjs` (root [tsconfig.json](tsconfig.json) is inherited; each app has its own).
- ESLint config is `eslint-config-snazzah` (root [.eslintrc.js](.eslintrc.js)). Run `yarn lint:fix` before committing.
- Contribution guideline ([CONTRIBUTING.md](CONTRIBUTING.md)): match existing style, discuss changes on Discord first, run your own instance to validate before sending PRs.

## graphify

This project has a graphify knowledge graph at graphify-out/.

Rules:
- Before answering architecture or codebase questions, read graphify-out/GRAPH_REPORT.md for god nodes and community structure
- If graphify-out/wiki/index.md exists, navigate it instead of reading raw files
- For cross-module "how does X relate to Y" questions, prefer `graphify query "<question>"`, `graphify path "<A>" "<B>"`, or `graphify explain "<concept>"` over grep — these traverse the graph's EXTRACTED + INFERRED edges instead of scanning files
- After modifying code files in this session, run `graphify update .` to keep the graph current (AST-only, no API cost)
