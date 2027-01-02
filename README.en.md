# <img src="./assets/logo.svg" alt="" width="36" height="36"> DSH Environment Manager

**Check whether your DeepSeek Harness plugins are running, back up your settings and restore what you need on a new computer.** Open **Plugins → Environment** to find startup failures, roll back an update or compare two copies of your settings before choosing which changes to keep.

[简体中文](./README.md) · English　|　[Install](#install) · [Backup and restore](#backup-and-restore) · [Changelog](./CHANGELOG.md)

| What you want to do | Where to start |
| --- | --- |
| Find a plugin that failed to start or needs a dependency | Filter **Plugins** by status and open **Details**. Checks are read-only by default. |
| Update a plugin or return to a previous version | Select **Check updates**. The manager records the previous version when it updates a plugin. Pausing a plugin leaves it installed. |
| Keep a copy before changing settings | Open **Local backups** to save a snapshot, set a schedule or export an offline archive. |
| Move settings between computers | Connect a private GitHub repository or WebDAV folder. Review differences and choose what to keep, replace or defer. |

![Environment dashboard with plugin health, cloud backup, filters and installed versions](./docs/screenshots/overview-en.png)

## Install

In the DSH desktop app, open **Plugins → Add plugin** and enter this GitHub source:

```text
github:Autner/dsh-environment-manager
```

Restart DSH and open **Plugins → 环境管理**. Version **0.7.0** is available from GitHub, not npm.

**Switch to English:** Click the blue **文/A** icon or the language name in the upper right and select **English**. Chinese is the default. The change takes effect immediately and is remembered locally. It does not change DSH or other plugins. Search accepts package names and available translated names.

## Backup and restore

### Create your first backup

1. **Choose the scope.** Open **Backup scope** in the upper right. Core items include the plugin list, enabled states, load order, compatibility settings, command protection rules and personal skills. You can also include workspaces, plugin memory, original memories and summaries.
2. **Choose where to save it.** For a local checkpoint, select **Local backups → Back up now**. To move to another computer, export a `.dsh.gz` archive or connect a private repository or WebDAV folder in **Cloud settings**.
3. **Review before uploading.** **Back up** shows changed and skipped files. A partial upload does not clear unselected sections. If you deleted a file locally, select it explicitly to remove it from the latest cloud backup.

<img src="./docs/screenshots/backup-en.png" alt="Backup scope with plugins, memory, workspace records and a custom folder" width="570">

**What stays behind?** Sign in again on a new device. The manager does not transfer its saved connections, model weights or local TUN ranges. Check custom folders, scripts and memories for private data. The credential scan cannot catch everything. Offline archives and WebDAV snapshots have no additional encryption, so use trusted private storage.

### Move to another computer or resolve conflicting edits

Install the manager on the destination computer. Choose **Restore** or **Local backups → Import and check**. Review the source, plugin versions, enabled states and destination folders before confirming.

| Choice | Result |
| --- | --- |
| Defer | Leave both versions unchanged and decide later. |
| Keep local | Leave this computer's copy untouched. You can upload it in a later backup. |
| Use cloud | Save a local copy first, then replace the selected content with the backup. |
| Delete after saving a copy | Explicitly remove a local file that was deleted in the cloud, keeping a recovery copy first. |

For example, suppose you changed a model path at work and edited command rules at home. When restoring at home, defer the work-specific path and keep your local rules. If another computer updated the cloud copy before your upload, fetch the latest differences rather than choosing by timestamp alone.

- **Local models:** Choose **Install later** if the engine and weights are not ready. Later, restore just the model folder and its settings from the same snapshot. Both legacy `dsh-local-web-toggle` and current `dsh-local-model-manager` backups are supported.
- **Memory:** Memory documents alone do not include every original entry. Opt in to original memories if needed. After restoring `memories.json`, enable the memory plugin, restart DSH and check that summaries have been rebuilt.
- **Different operating systems or paths:** Choose local destinations again. If TUN is enabled and pages work in your browser but not in DSH, follow the restore prompt to check the proxy range on this device.
- **Undo a restore:** Open **Local backups → Pre-restore copies** and compare files before restoring. If DSH will not start, exit it and run the recovery command you copied earlier. Without a backup ID it lists copies without changing files. Installing or reverting plugins may still require an internet connection.

## Everyday use

- **Health checks:** The list groups plugins by status, then sorts by package name, ten per page. This does not change load order. A plugin whose only issue is an outdated version requirement may qualify for an override. Missing modules and startup failures need separate attention. An override does not guarantee every feature works.
- **Fixes and updates:** Checks do not change DSH settings by default. Choose **Apply fixes** or explicitly enable automatic fixes. The manager saves a local snapshot before updates it performs. Save one yourself before updating outside the manager.
- **Lists and exact versions:** Use **More tools** to export a list or preview a Markdown, JSON or text import before installing. A list alone does not restore settings. Use `package@version` to install a specific version.
- **Scheduled backups:** Off by default. Choose every 15 minutes, hourly or daily. While DSH runs, snapshots are saved on changes or when the latest copy is missing or unreadable. Cleanup keeps the latest ten, one from each of the last six months with backups and all locked copies. Cloud history is unaffected.
- **WebDAV:** Use an existing private HTTPS folder. Connecting only reads data. **Test read/write and overwrite protection** creates and removes a temporary file. The merged backup limit is 10 MiB. Windows can store encrypted credentials. Auto-connect does not upload or restore anything. New logins on macOS and Linux last for the session only.

<details>
<summary>Example plugin list</summary>

Use one plugin per line in Markdown or plain text. Unpinned npm packages default to the latest release. You can also import the exported `plugins.json`. Unrecognized lines are flagged and skipped.

```text
dshmarket
dsh-ops@0.5.11
example-plugin — github:owner/repo
```

</details>

## Upgrade from a previous version

The previous repository, `Autner/dsh-compat-keeper`, redirects to the current project, not a fixed version. For the old release, see [v0.4.1](https://github.com/Autner/dsh-environment-manager/releases/tag/v0.4.1). Existing npm installations do not change names automatically.

1. Back up your DSH profile and `~/.dsh/plugin-guard/`. Note the old version and installation source.
2. Disable `dsh-compat-keeper` or `dsh-plugin-guard` if present, then install the new GitHub source above. Keep only one manager active.
3. Restart DSH, check for a single Environment tab and inspect history and restore previews. Existing data, API routes and legacy manifests remain compatible. Restore does not reinstall the manager itself.

## Data, permissions and removal

Checks read the DSH runtime, current profile, installed plugins and startup status. Reports, snapshots and connection settings live under `~/.dsh/plugin-guard/`. If the manager cannot recognize the DSH layout, it blocks configuration writes.

| Action | Files or services involved |
| --- | --- |
| Apply fixes, pause or resume plugins | Profile files including `compatibility.json` and `package.json`. Previous versions are saved as `.bak-plugin-guard` copies. |
| Install an exact version or check for updates | May add a version exception to `pnpm-workspace.yaml`. Checks query npm; installations use the DSH package manager. |
| Back up or restore | Reads or writes the selected files. GitHub uses the official authorization page and API. WebDAV uses the selected folder. Legacy GitHub authorization can be migrated to encrypted storage on Windows. |

Remove `@autner/dsh-environment-manager` in DSH and restart. Removal does not undo existing compatibility overrides. To revert them, exit DSH, save the current files and review the corresponding backup copies before restoring. Deleting the manager's data directory also deletes local snapshots and recovery copies.

## Development

- The local API retains `/api/plugin-guard/`, checks same-origin requests and requires `x-dsh-plugin-guard: 1`. Restart requires a direct loopback connection.
- Local snapshots live under `~/.dsh/plugin-guard/backup/library-*/`. Sync state is separate for each profile and destination. The icon is available as [SVG](./assets/logo.svg) and [PNG in multiple sizes](./assets/).

Use Node.js 22 or later. There are no additional runtime dependencies. Run `npm test` in the repository root. Tests requiring a local DSH installation or a specific OS are skipped when unavailable.

[MIT license](./LICENSE)
