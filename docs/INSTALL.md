# Installation, verification, and data handling

## Install

This bundle supports DSH `^0.2.3-alpha.2` and Node.js `>=24.0.0`. It uses Node's built-in `node:sqlite`; no external service or native npm module is required.

For a source checkout, clone or download this repository, then use DSH **Plugins** → **Add plugin** to select the package directory containing `package.json` and `cordis.patch.yml`. Verify the bundle row is named `Long-term memory` and enabled. When distributing a release archive, include the files selected by the package `files` allowlist.

## Initial use

- Save only deliberately curated notes with `ltm_save`.
- Use `ltm_search` for a bounded summary, then `ltm_read` when full text is needed.
- For edits, pass the returned `id` and current `revision` as `expectedRevision` along with the full replacement title and content.
- Use `ltm_history` to inspect prior snapshots. `ltm_delete` requires the current revision and retains the history while retiring the active entry.
- Choose `archive` to keep a note out of automatic prompt recall. Search can still include archive entries when asked.

## Database safety and backups

The default database is `~/.dsh/memory/dsh-ltm-standalone.sqlite`. This location is intentionally distinct from other memory plugins. The first run creates a version-1 schema in a new, empty file. Existing unversioned files with user objects, files with a different application id, and schema versions other than 1 are rejected without automatic import or migration. Keep a backup before any manual database maintenance.

To back up, stop DSH or otherwise ensure no write is in progress, then copy the database file and any SQLite `-wal`/`-shm` sidecar files together. To restore, stop DSH, restore the set to the same path, and start DSH. Use SQLite-aware backup procedures if copying while the database is active.

To use a different database location, edit the `new MemoryStore()` call in `index.js` to pass an absolute path, for example `new MemoryStore('/absolute/path/to/dsh-ltm.sqlite')`, then install your own build. This is a source-level setting; the current bundle does not expose a runtime path setting.

## Privacy and removal

The database contains plaintext notes. Core notes are bounded and copied into the system prompt; prompt contents may be sent to the configured model provider. Explicit tool reads/searches likewise return memory content or summaries to the model. The plugin itself has no network client and sends no telemetry.

Disabling or removing the plugin unregisters its tools and prompt section but leaves the SQLite database intact. To remove data, first disable the plugin, then make a backup if needed and manually remove only `dsh-ltm-standalone.sqlite` and its SQLite sidecar files from the path above. Do not delete or replace another plugin's database.

## Verify a local package

Run `node --check index.js`, `node --check lib/store.js`, `node --check lib/tools.js`, `node --test`, and `npm pack --dry-run`. The tests create disposable SQLite files under the operating system's temporary directory.