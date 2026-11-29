# @overspread/dsh-ltm

An independent, local-first long-term memory bundle for DeepSeek Harness. It stores only notes explicitly saved through its tools; it does not import from another memory plugin or read session history.

## What it does

- Saves notes in a dedicated SQLite file at `~/.dsh/memory/dsh-ltm-standalone.sqlite` by default.
- Searches titles and contents, including CJK substrings (SQLite FTS5 trigram tokenizer; shorter queries use a literal substring fallback).
- Supports `core` and `archive` tiers. Only `core` notes are eligible for prompt recall; `archive` notes are excluded unless explicitly searched.
- Retains each saved revision. Updates and deletions require an expected revision; a mismatch fails instead of overwriting a newer change.
- Adds at most eight core notes and 4,500 characters to the system prompt. Oversized notes are clipped to fit and marked as truncated.
- Refuses unversioned databases containing application objects and unsupported schema versions without migrating them.

The registered tools are `ltm_search`, `ltm_read`, `ltm_save`, `ltm_delete`, and `ltm_history`. Updates to an existing entry must provide its id and current `expectedRevision`; `ltm_save` requires the complete replacement title and content.

## Install from this repository

1. Obtain the repository on a machine running DSH `0.2.3-alpha.2` or a compatible release and Node.js 24 or later.
2. In DSH open **Plugins** → **Add plugin** and choose the checked-out package directory, or use the locally available plugin installer with that directory.
3. Enable the `Long-term memory` plugin if it is not enabled automatically.
4. Call `ltm_save` to add a curated note, then `ltm_search` to find it. Use `ltm_history` to inspect revisions.

The package is intentionally marked `private` in npm metadata: this project is distributed as a DSH bundle from its source repository, not as an npm release. See [installation and data handling](docs/INSTALL.md) for verification, backups, and removal steps.

## Build and test

Requires Node.js 24 or later, which provides `node:sqlite`.

```sh
node --check index.js
node --check lib/store.js
node --check lib/tools.js
node --test
npm pack --dry-run
```

Tests use temporary databases and do not touch the default user database.

## Data and privacy

Memory text is stored as plaintext in a local SQLite file. Do not save secrets, passwords, or data you cannot send to your configured model provider. Core memories included in a system prompt may be sent with a normal model request. Tool search/read results are also returned to the model when those tools are called. No network transmission or telemetry is implemented by this package.

## License

MIT. See [LICENSE](LICENSE).