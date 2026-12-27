# JiCompta MCP (local stdio)

This stdio-only server runs on the same machine as the MCP client. Pass one argument: the Google Drive repository folder **ID** (recommended) or its exact name. There are no permission flags. The server can read and change records, backups, PDFs, and repository files in production if your Google account has the required access. Connect it only to clients you trust to make those changes.

## Install and sign in

1. Install Node 22.13+ (22.x), or Node 24+. Run `npm ci` in this directory.
2. In Google Cloud, enable the **Drive**, **Sheets**, and **Docs** APIs and configure the OAuth consent screen. For an external app in Testing, add your Google account as a test user. Google may expire refresh tokens for testing apps after seven days.
3. Create a Google OAuth client of application type **Desktop app** (not Web application). Download its JSON as `~/.config/jicompta-mcp/oauth-client.json` and restrict file access to your user (`chmod 600` on Unix), or inject `JICOMPTA_GOOGLE_CLIENT_ID` and `JICOMPTA_GOOGLE_CLIENT_SECRET` through your local environment/secret manager. Do not put credentials in this repository or a shared MCP configuration.
4. Connect your MCP client as shown below, then call `get_repository`. On first use, or if Google access expires or lacks permissions, JiCompta tries to open your browser and returns a sign-in URL. Open that URL manually if needed, choose the account with repository access, and grant all permissions. Then retry the tool without restarting the server. The sign-in link expires after five minutes.

Use the MCP `login` tool to sign in again or switch accounts. The fallback is `./bin/jicompta-mcp login` from this directory. Sign-in temporarily opens a callback on the launcher machine's loopback interface; open the authorization URL in a browser that can reach that loopback address.

The refresh token is encrypted in `~/.config/jicompta-mcp/session` (mode `0600` on Unix); the encryption key is held by your OS credential store. On Linux, use an unlocked Secret Service provider (such as GNOME Keyring or KWallet) accessible from the client process's desktop session.

## Connect your MCP client

Use the same local user and machine as for login. Replace `/abs/path/to/jicompta` with your checkout path. The only argument, `FOLDER_ID`, is the part after `/folders/` in the repository's Google Drive URL (omit any query string). For several repositories, add one server entry per folder ID. The launcher finds Node on `PATH` or in the standard macOS Homebrew locations; if needed, set `JICOMPTA_NODE` in the client's environment to the Node executable.

**Claude Desktop** (`claude_desktop_config.json`) and **Cursor** (e.g. `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "jicompta": {
      "command": "/abs/path/to/jicompta/mcp/bin/jicompta-mcp",
      "args": ["FOLDER_ID"]
    }
  }
}
```

**Claude Code**:

```sh
claude mcp add --transport stdio jicompta -- /abs/path/to/jicompta/mcp/bin/jicompta-mcp FOLDER_ID
```

**Devin**: In **Customize → MCPs**, add a custom **STDIO** server. Set **Command** to `/abs/path/to/jicompta/mcp/bin/jicompta-mcp` and add one **Arguments** entry: `FOLDER_ID`. Devin runs the launcher in its own environment, where it needs the checkout, Node, and its own OAuth login with a working credential store. Hosted Devin does not connect to a launcher on your laptop.

After connecting, call `get_repository` to verify the selected repository. Diagnostics go to stderr; stdout is reserved for the MCP protocol.

## Tools

| Tools | Input and behavior |
| --- | --- |
| `get_repository` | Repository config, schema version, revision and environment. |
| `login` | Start Google sign-in again or switch accounts. Complete the sign-in in your browser, then retry your tool. |
| `list_clients`, `list_types_prestation`, `list_prestations`, `list_paiements`, `list_depenses` | List records with `limit`, `offset` and entity-specific exact-match filters. |
| `get_<record>` | Read one record by stable `id`. |
| `create_<record>` | Supply a `record` object. For paiements include `client` and `prestation_ids`; JiCompta derives the total, allocates the reference, and links the prestations. |
| `update_<record>` | Supply `id` and a `changes` object containing only fields to edit. Payments accept only `date_encaissement`, `mode_encaissement`, and `notes`. Use the empty string to clear optional text. |
| `delete_<record>` | Supply `id`. The existing deletion restrictions apply, e.g. collected payments cannot be deleted. |
| `run_audit` | Run a fresh audit; set `check_pdfs: true` to include Drive PDF inventory and link checks. |
| `read_journal` | Read newest first with `limit`, `offset`, and optional `filter`: `action`, `entite`, `identifiant`, `action_id`, `niveau`, or `statut`. |
| `backup_create` | Copy the live spreadsheet into the repository folder. PDFs and templates are not copied. |
| `backup_list` | List newest first; pass the returned `nextPageToken` as `pageToken`. Optional `limit` sets the page size. |
| `backup_read` | Read a backup by Drive `id`, including typed sheet values, `_Meta`, and Journal. |
| `backup_update` | Supply Drive `id` and `name` (keep the `compta_backup_` prefix), `description`, or both. Changes Drive metadata only. |
| `backup_delete` | Permanently delete a backup by Drive `id`. |
| `backup_restore` | Restore from backup Drive `id`, taking a safety copy and running migrations. Check `migrationsCompleted` separately from `restored`. |
| `backup_compare` | Compare backup Drive ID `a` to Drive ID `b` or `b: "live"`. Reports sheet headers and stable-ID row/field changes (and `_Meta` by key), ignoring row order. Journal headers are compared, not history. Missing and duplicate IDs are flagged. `limit` bounds details (default 100, max 500), not counts. |
| `document_generate`, `document_get` | Generate and link a PDF, or read the existing link. Supply paiement stable `id` and `kind` (`facture` or `recu`). Reçus require a collected payment. |
| `document_regenerate`, `document_delete` | Same inputs. Replace or unlink the PDF before trashing the previous one. A `cleanupWarning` means the link change committed but the old file was not trashed. |
| `drive_list` | List a `folderId` (defaults to the repository root). Set `recursive: true` to include subfolders. Pass `nextPageToken` as `pageToken` with the same folder and recursion options, even if a page is empty. Tokens are local to the running server. Each result includes the listing entry and its resolved `targetId`. |
| `drive_get_metadata` | Get Drive metadata by `id`, resolving an in-repository shortcut to its target. |
| `drive_read` | Download a file by `id` as `base64`. For Google Docs supply `format: "text"` or `"pdf"`; for Google Sheets supply `"csv"` (first tab) or `"pdf"`. `maxBytes` defaults to 5 MiB and may be lowered. |
| `drive_upload` | Create a file with `name`, `mimeType` and `base64` (max 5 MiB), plus optional `description` and `folderId` (defaults to the repository root). |
| `drive_update` | Change a file's `name`, `description`, or `mimeType`; replace its bytes with `base64` (max 5 MiB), and/or move it to `folderId`. Google-native files support metadata and moves, not binary replacement. |
| `drive_trash` | Trash an in-repository file by `id`. The repository root cannot be moved or trashed. |
| `sheet_read_range` | Read a spreadsheet by Drive `id` and A1 or named `range`. Defaults to unformatted values; set `formatted: true` for display values. |
| `sheet_write_range`, `sheet_append` | Supply spreadsheet Drive `id`, A1 or named `range`, and a two-dimensional `values` array. `valueInputOption` defaults to `RAW`; use `USER_ENTERED` for Sheets parsing (including formulas). Append inserts rows after Sheets' detected table. |

`<record>` is `client`, `type_prestation`, `prestation`, `paiement` or `depense`. Updates and deletes accept an optional `expected` object; all supplied fields must match the current record exactly (`null` matches an absent optional field). For example: `update_client({ id: "…", changes: { nom: "Nouveau nom" }, expected: { nom: "Ancien nom" } })`.

Mutation responses report whether the write committed, the stable ID on success, the existing mutation result (e.g. payment reference or rename cascade counts), and audit findings when the repository's safe mode is on. An audit/refresh failure after a commit does not make the write retryable. If `committed` is `null`, check the records or journal before retrying. There is no standalone prestation link/unlink tool: the existing mutations link on payment creation and detach on deletion of an uncollected payment.

Generated PDFs are shared with anyone who has the link. Document link mutations use safe mode and are journaled. A PDF is trashed only if it belongs to the repository's matching document folder and is no longer linked from a payment. If a Sheets write is unconfirmed, the server leaves the PDFs in place and reports `committed: null`; verify the link and journal before retrying.

Raw tools check Drive ancestry, including both the shortcut and its resolved target. Out-of-repository targets are rejected and omitted from listings. Mutations through a shortcut act on the resolved target, not the shortcut entry. Drive does not make ancestry validation and the subsequent operation atomic; avoid moving files concurrently with repairs.

Raw Sheets writes bypass business validation and safe-mode gates. Writes to the live **Compta** spreadsheet first take a backup and return its `backupId`. Then the server bumps `_Meta.revision`, journals the write, and returns a fresh audit. Writes to other spreadsheets do not create backups. The Sheets values write and the revision/journal batch are separate API calls: if an operation returns a `bookkeeping.error`, the cells may already have changed even though the revision and journal were not confirmed. Inspect `committed`, `bookkeeping`, and `audit` before retrying, and use the backup if needed. Avoid concurrent repairs in the web app and MCP.

## Development checks

Install the root package's dependencies as well to run the shared Sheets emulator tests.

```sh
npm run typecheck
npm test
```
