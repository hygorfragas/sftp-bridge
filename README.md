# SFTP Bridge — Plugin for Orca IDE

**English** · [Português (Brasil)](./README.pt-BR.md)

[Open in Orca (Community Catalog)](https://orca.dev/plugins/hygorfragas.sftp-bridge?catalog=community) · [Repository](https://github.com/hygorfragas/sftp-bridge) · Developed by **[Hygor Fragas](https://github.com/hygorfragas)**

![SFTP Bridge Cover](./assets/cover.png)

SFTP bridge built into the **Orca IDE** sidebar with unified support for:
- **SSH hosts** configured in Orca (`orca host list`) and in `~/.ssh/config` (inheriting `ProxyJump`, `IdentityFile`, `ssh-agent` and VPN routes)
- **Remote Orca Servers** (`ssh-tunnel` linked automatically, plus servers paired via VPN IP with smart detection and one-click linking)
- **Manual SSH connections** (private key or user/password stored in the OS's encrypted keyring via `secrets:own`)

## Features

- **Local ⇄ Remote and Remote A ⇄ Remote B (multi-session):**
  - Opens in **`Local × Remote`** by default; hover over the header of either pane (`LOCAL ⌄` or `REMOTE ⌄`) to switch its source to any other server and transfer files directly **between two remote servers** (SSH, Remote Orca Server via VPN/tunnel or manual, in either direction).
  - **Remote ⇄ Remote** transfers stream directly in memory (64 KB blocks) without temporary files on the local disk, while keeping **exact pause/resume**, **visual diff** and **`.bak` backup**.
- **Automatic sync with Orca + Connections Manager:**
  - Hosts and Remote Orca Servers already connected in Orca are automatically ready (🟢) in SFTP Bridge, with background sync (detects new hosts, reconnects and disconnects automatically).
  - Dedicated **SFTP Connections & Hosts manager (`🖥️`)** and **Quick Hub (`⚡` / status bar)** with an always-pinned top bar, live status (🟢 connected · 🟡 reconnecting · 🔴 disconnected) and `Left`/`Right` indicators for the hosts in use.
- **Smart responsive layout (Tabs ↔ Menu ↔ Split):**
  - **Split mode (`>= 520px`, Electerm style):** side-by-side panes with a resizable divider, **synchronized navigation (`🔗 Sync`)**, drag and drop between panes, **drag straight from the macOS Finder** to upload, and a prominent transfers button/drawer.
  - **Tabs mode (`< 520px` or manual):** `Local` | `Remote` | `Transfers` with a dynamic badge/red dot; below `310px` the tabs turn into a compact dropdown menu.
- **Full session persistence:** remembers both panes' endpoints, the local and per-host remote folders, layout, divider and `Sync` state when you leave and return to the panel.
- **Maximum overwrite safety:** automatic conflict detection for uploads, downloads and remote-to-remote transfers with the **destination server explicitly highlighted** (even when the paths are identical), **line-by-line visual diff**, and the options **Create a `.bak` backup before replacing**, **Rename and keep both** or **Skip conflicting files**.

![Remote-to-Remote Conflict & Diff Preview](./assets/screenshot-remote-diff.png)
- **Complete transfer queue:** pause, start/resume from the exact byte (`.orca-sftp.part`), stop/cancel, priority (high, normal, low), reordering (top, up, down), speed, ETA and an item in Orca's status bar.
- **Recursive search in subfolders:** finds files in deep directories both locally and remotely (`find`) and opens them straight in the editor or preview.
- **Live log viewer (`tail -f`):** follow remote or local logs as they stream, with a real-time filter, scroll pause and line wrapping.
- **Quick editor + Markdown and image preview:** edit `.md`, `.txt`, `.srt`, `.json`, `.yml`, `.env` and code right in the panel (`⌘S` / `⌘F`), toggle **Edit ↔ Preview** for Markdown files, and view images (`.png`, `.jpg`, `.svg`, `.webp`, `.gif`) with zoom without downloading them.
- **Context menu (right click):** upload/download (normal or priority), edit, view image, `tail -f`, compress (`.zip` / `.tar.gz` on the server or locally), extract (`.zip`, `.tar.gz`, `.tgz`, `.tar`, `.tar.bz2`, `.tar.xz`, `.gz`, `.7z`, `.rar`; compressing and extracting run without a time limit and can be cancelled), new folder, new file, rename, copy path, `chmod` and delete with confirmation.
- **Languages:** the panel, messages and notifications follow Orca's interface language — English, Português (Brasil), Español and Deutsch; any other language falls back to English. Command and setting names in Orca's settings stay in English, since Orca does not translate plugin manifests.

## Development and validation

```bash
npm install
npm run build
npm run typecheck
orca plugin test . --json
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
```

Translations live in `src/shared/i18n/locales/<locale>/`; English (`en`) is the source catalog, and every other locale must define the same keys and placeholders (checked by the type checker and `tests/i18n.test.ts`). To add a language, copy the `en` folder, translate it and register the locale in `src/shared/i18n/index.ts`.

## License

MIT — see [LICENSE](./LICENSE).
