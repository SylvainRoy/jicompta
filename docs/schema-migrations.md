# Schema Migration Framework

## Overview

JiCompta uses Google Sheets as its datastore. As the application evolves, the sheet structure (tabs, columns, headers) may change. The migration framework ensures that existing user spreadsheets are upgraded safely and automatically, without data loss.

## Architecture

### _Meta Sheet

Every JiCompta spreadsheet contains a hidden `_Meta` sheet that tracks the current schema version:

| key            | value |
|----------------|-------|
| schema_version | 7     |
| environment | `production` on `jicompta.web.app`, `test` on other hosts for new setups |
| revision       | 0     |
| last_paiement_reference | |

- **New setups** (`autoSetup()`): The `_Meta` sheet is created with `schema_version` set to the latest version and the environment set to `production` only on `jicompta.web.app` (`test` on other hosts). No migrations run.
- **Existing setups** (pre-framework spreadsheets): On first load, `ensureMetaSheet()` creates the `_Meta` sheet with version `0`, meaning all migrations are pending. The `add_environment_to_meta` migration continues to initialize legacy spreadsheets as `production`.

### Migration Registry

All migrations are defined in the `MIGRATIONS` array in `src/services/googleSetup.ts`:

```ts
const MIGRATIONS: Migration[] = [
  { version: 1, name: 'add_depense_sheet', run: async (id) => { ... } },
  { version: 2, name: 'add_prestation_associatif_column', run: async (id) => { ... } },
  // Future migrations go here
];
```

Each migration has:
- **version**: Sequential integer, starting at 1. Must be strictly increasing.
- **name**: Descriptive identifier for logging (e.g., `add_depense_sheet`).
- **run**: Async function that receives the `spreadsheetId` and performs the migration.

### Execution Flow

When the app loads (`DataContext.refreshAll()` -> `runMigrations()`):

1. `ensureMetaSheet()` creates the `_Meta` sheet if missing (version defaults to `0`).
2. `getSchemaVersion()` reads the current version from `_Meta`.
3. Pending migrations are filtered: `MIGRATIONS.filter(m => m.version > currentVersion)`.
4. If no pending migrations, return early (single API call overhead on normal loads).
5. **Required backup**: Before any migration runs, a backup of the spreadsheet is created in the `Comptabilite/` folder. This allows the user to restore their data if a migration fails or produces unexpected results. If the backup cannot be created or the folder is missing, migrations are refused before any pending migration runs and `schema_version` remains unchanged.
6. For each pending migration in order:
   - Execute `migration.run(spreadsheetId)`
   - Update `schema_version` in `_Meta` to `migration.version`
7. `clearColumnMapCache()` invalidates the header-based column cache (since migrations may add columns or sheets).

Migration failures stop the refresh: the application does not load a new data snapshot, retains the previous data in memory, and reports the migration error. A spreadsheet whose schema version is newer than the running application is also blocked from loading.

### Restoring Backups

The Settings restore flow previews parsed entity counts and audit error/warning totals before confirmation. It creates a safety copy of the current spreadsheet, then restores business-sheet values, metadata, and one restore journal entry in a single `batchUpdate`. Values are read unformatted and written with their original number/boolean types. The restore increments the current `_Meta.revision`, keeps the current `environment` and `safe_mode`, and retains the greater current/backup payment-reference counter. Existing Journal history is not replaced.

After the batch succeeds, `DataContext.reloadAfterRestore()` clears its per-spreadsheet migration marker and reloads the data. This causes migrations to run when an older-schema backup was restored.

### Header-Based Column Resolution

The app reads data by column **name** (from the header row), not by column **position**. This means:

- A migration that adds a new column won't break older app versions reading the same sheet (unknown columns are ignored).
- Column reordering (e.g., manual edits in Google Sheets) doesn't cause data corruption.
- Missing optional columns gracefully default to `undefined` or `false`.

This is implemented via `readSheetWithHeaders()` and `getColumnMap()` in `src/services/googleSheets.ts`.

## How to Add a New Migration

### Step 1: Append to MIGRATIONS

Add a new entry at the end of the `MIGRATIONS` array in `src/services/googleSetup.ts`:

```ts
const MIGRATIONS: Migration[] = [
  // ... existing migrations ...
  {
    version: 8, // current schema is version 7; increment by one
    name: 'add_some_new_column',
    run: async (spreadsheetId: string) => {
      // Your migration logic here
    },
  },
];
```

`LATEST_SCHEMA_VERSION` is derived automatically from the last migration.

### Step 2: Write the Migration Function

Follow these rules:

1. **Idempotent**: Check before modifying. If the migration has already been applied (e.g., column already exists), return early without error.
2. **Non-destructive**: Never delete columns or data. Only add new sheets, columns, or default values.
3. **Self-contained**: Use the `sheetsRequest()` helper (already in scope). Do not depend on other migrations having run in the same session.
4. **Handle failures gracefully**: If a migration fails partway, the version in `_Meta` won't be updated. On next app load, the migration will retry from where it left off (this is why idempotency matters).

### Step 3: Update createSpreadsheet() If Needed

If your migration adds a new sheet or column, also update `createSpreadsheet()` so that **new setups** get the final schema directly without needing to run migrations. This keeps `autoSetup()` fast and ensures consistency.

### Step 4: Update Types and Services

If you added a new field:
- Add the field to the relevant type in `src/types/index.ts`.
- Update the corresponding read function in `src/services/googleSheets.ts`.
- Update the corresponding mutation in `src/services/mutations.ts` to include the field in its transaction plan.

Thanks to header-based resolution, you do **not** need to update column letter mappings or hardcoded ranges.

### Example: Adding a "notes" Column to Clients

```ts
// 1. Migration in MIGRATIONS array:
{
  version: 3,
  name: 'add_client_notes_column',
  run: async (spreadsheetId: string) => {
    // Check if column already exists
    const response = await sheetsRequest(
      `/${spreadsheetId}/values/${encodeURIComponent('Clients!F1:F1')}`
    );
    if (response.values?.length > 0 && response.values[0].length > 0) return;

    // Add header
    await sheetsRequest(
      `/${spreadsheetId}/values/Clients!F1:F1?valueInputOption=RAW`,
      'PUT',
      { values: [['notes']] }
    );
  },
},

// 2. Update createSpreadsheet() headers:
{ range: 'Clients!A1:F1', values: [['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'notes']] }

// 3. Update types/index.ts:
export interface Client {
  // ... existing fields ...
  notes?: string;
}

// 4. Update googleSheets.ts getClients():
clients.push({
  // ... existing fields ...
  notes: getCellOptionalString(row, columns, 'notes'),
});

// 5. Read the optional column in googleSheets.ts and include it in the
//    field-level values built by mutations.ts for client inserts and updates.
```

## Current Migrations

| Version | Name | Description |
|---------|------|-------------|
| 1 | `add_depense_sheet` | Adds the `Depense` sheet with headers (date, compte, montant, description) |
| 2 | `add_prestation_associatif_column` | Adds the `associatif` column (F) to the `Prestation` sheet, defaults existing rows to `FALSE` |
| 3 | `add_notes_columns` | Adds `notes` column to both `Prestation` and `Paiement` sheets |
| 4 | `add_journal_sheet` | Adds the `Journal` sheet used for mutation audit entries |
| 5 | `add_environment_to_meta` | Adds the environment setting to `_Meta` |
| 6 | `add_ids_and_counters` | Adds stable `id` columns to all five business sheets, assigns IDs to non-empty rows, and adds `_Meta.revision` and `_Meta.last_paiement_reference`. Seeds the payment-reference counter from valid 10-digit references in `Paiement` and `Journal`. |
| 7 | `group_journal_actions` | Appends `action_id`, `niveau`, `operation`, `origine`, `statut`, `revision`, `utilisateur` and `appareil` to Journal. Existing rows are unchanged. |

Migration 6 is idempotent: it preserves existing IDs and non-empty counter values, fills only missing IDs, and seeds an absent or blank payment counter. New spreadsheets are created with the same IDs, metadata keys, and headers.

The safe-mode audit also runs after the first successful data load for each spreadsheet. It checks raw unformatted cells for text-stored amounts, data beyond header width, missing or duplicate stable IDs, payment reference format/counter mismatches, date order, duplicate or unknown headers, schema version, and repeated payment `AJOUT` journal entries.

## Key Files

| File | Role |
|------|------|
| `src/services/googleSetup.ts` | Migration registry, `_Meta` sheet management, `runMigrations()` |
| `src/services/googleSheets.ts` | Header-based reads and write snapshots (`readSheetWithHeaders`, `getColumnMap`, `clearColumnMapCache`) |
| `src/services/mutations.ts` | Entity-level mutation plans using stable IDs |
| `src/services/transaction.ts` | Atomic write transactions and revision checks |
| `src/contexts/DataContext.tsx` | Calls `runMigrations()` once per session before first data load |
| `src/types/index.ts` | Data model types matching sheet columns |
| `src/constants/index.ts` | Sheet tab names (`SHEET_TABS`) |
