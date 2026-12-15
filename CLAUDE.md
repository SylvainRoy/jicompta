# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev       # Start Vite dev server on http://localhost:5173
npm run build     # TypeScript compile + Vite production build → dist/
npm run preview   # Preview production build locally
npm run lint      # ESLint check
npx vitest run    # Run all tests (Vitest + React Testing Library)
npx vitest run src/__tests__/path/to/file.test.ts  # Run a specific test file
```

## Architecture Overview

### Serverless Architecture

This is a **fully client-side application** with no backend server. All data is stored in the user's Google Drive:

- **Data storage**: Google Sheets (5 business tabs: Clients, TypeDePrestation, Prestation, Paiement, Depense)
- **PDF generation**: Google Docs templates → PDF export → Drive storage
- **Authentication**: Google OAuth 2.0 (implicit flow, access tokens only)
- **Configuration**: Auto-detected from Drive + cached in localStorage

**Critical**: Each user has their own isolated data in their Google Drive (`Comptabilite/` folder). The app never stores or shares data between users.

### State Management Architecture

The app uses **React Context API** with a three-layer context structure:

1. **AuthContext** (`src/contexts/AuthContext.tsx`)
   - Manages Google OAuth session
   - Loads/validates access tokens from localStorage
   - Provides: `user`, `isAuthenticated`, `logout`, `handleGoogleSuccess`

2. **ConfigContext** (`src/contexts/ConfigContext.tsx`)
   - Manages Google Drive resource IDs (spreadsheet, templates, folders)
   - Cached in localStorage as `jicompta_config`
   - Auto-detected from Drive on first login via `checkExistingSetup()`
   - Provides: `config`, `isConfigured`, `saveConfig`, `clearConfig`

3. **DataContext** (`src/contexts/DataContext.tsx`)
   - **Most important context** - manages all business data
   - Loads data from Google Sheets when `isAuthenticated && isConfigured`
   - Provides CRUD operations for: clients, typesPrestations, prestations, paiements
   - Mutations use `src/services/mutations.ts`, then apply the fresh snapshot returned by the atomic transaction
   - Provides: `refreshAll()`, `addClient()`, `updateClient()`, etc.

**Context Provider Order** (in `App.tsx`):
```
AuthProvider
  → ConfigProvider
    → DataProvider
      → NotificationProvider
        → App Routes
```

This order matters: ConfigContext depends on AuthContext, DataContext depends on both.

### Data Flow Pattern

**On App Load**:
1. `AuthContext` initializes → loads token from localStorage → validates with Google
2. `ConfigContext` initializes → loads config from localStorage
3. `DataContext` useEffect triggers when `isAuthenticated && isConfigured` → calls `refreshAll()`
4. `refreshAll()` runs schema migrations if needed → loads one validated snapshot of all business sheets → updates state → runs one safe-mode audit after the first successful load per spreadsheet

**On User Action** (e.g., add client):
1. User submits a form → calls `addClient(client)` from DataContext
2. DataContext asserts readiness and calls `mutationsService.addClient()`
3. The mutation acquires the in-tab write lock, reads a fresh write snapshot, validates the entity and audit gate, then builds one atomic `spreadsheets.batchUpdate`
4. Inserts use `appendCells`; updates name only the changed fields; the transaction increments `_Meta.revision` once and appends its business journal entry in the same batch
5. DataContext applies the transaction's returned snapshot, notifies, and runs the safe-mode audit in `finally`

**Restore**:
1. Settings reads the backup's business sheets, `_Meta`, and `Journal` with unformatted values, parses the data, and displays entity counts plus audit error/warning counts before enabling confirmation
2. Restore takes a safety copy, then under `withWriteLock` clears and writes business sheets and updates `_Meta.revision` in one `batchUpdate`; backup values retain their number/boolean types, and the restore entry is appended without replacing current `Journal` history
3. Settings calls `reloadAfterRestore()`, which reruns migrations for older backup schemas before loading and auditing the restored snapshot

**Important**: Mutations require `dataReady`; while a snapshot is unavailable they throw before making a write request. Refreshes are generation-ordered, and a failed refresh preserves the last good data while marking it unavailable. `refreshAll()` reports its failure after updating state; `refreshClients()` and the other compatibility refresh methods all refresh the full snapshot. A stale entity triggers a refresh and is then rejected so the user can retry. When data is unavailable, `Layout` shows the error and a retry action.

Sheets has no compare-and-set; a write from another device in the few-hundred-millisecond window between the revision re-read and `batchUpdate` cannot be detected.

## Google APIs Integration

### Services Layer (`src/services/`)

- **googleAuth.ts**: OAuth flow, token management, user info fetching
- **googleSetup.ts**: Auto-setup wizard, Drive resource creation, config detection, schema migration framework
- **googleSheets.ts**: Consistent reads, write snapshots, header-based column resolution, audit reads, and best-effort non-business journal logging
- **mutations.ts**: Entity-based business mutations built on the atomic transaction engine
- **transaction.ts**: Fresh-snapshot validation, ID targeting, revision checks/retries, safe-mode gating, and atomic Sheets batch construction
- **googleDocs.ts**: PDF generation (factures/reçus) via template copying and replacement

### Auto-Configuration System

The app can automatically detect existing setups or create new ones:

**Detection Flow** (`googleSetup.ts::checkExistingSetup()`):
1. Search Drive for folder named `Comptabilite`
2. Search inside for spreadsheet named `Compta`
3. Find subfolders: `Factures`, `Recus`, `Modeles`
4. Find templates: `Modèle de Facture`, `Modèle de Reçu`
5. Return `SetupConfig` with all IDs

**Auto-Setup Flow** (`googleSetup.ts::autoSetup()`):
1. Create `Comptabilite/` folder structure
2. Create `Compta` spreadsheet with 5 business tabs + headers and the `fr_FR` locale
3. Create invoice and receipt templates in `Modeles/`
4. Return `SetupConfig` with all new IDs

### Google Sheets Data Model

**Row indexing**: Row 1 = headers, data starts at row 2. `_rowNumber` is a zero-based, legacy fallback only for an original entity that has no stable ID; never use a list index or row number as the primary mutation target.

**Header-based column resolution**: The app reads column names from the header row and maps data by name, not position. This ensures compatibility across app versions and resilience to column reordering. See `readSheetWithHeaders()` and `getColumnMap()` in `googleSheets.ts`.

Business data is loaded with one `values:batchGet` request. Required headers are validated before the snapshot is exposed; reads use `UNFORMATTED_VALUE` and whole-sheet ranges so values do not depend on the spreadsheet's display locale.

**Sheets structure**:
- `Clients`: nom, email, telephone, adresse, numero_siret, id
- `TypeDePrestation`: nom, montant_suggere, id
- `Prestation`: date, nom_client, type_prestation, montant, paiement_id, associatif, notes, id
- `Paiement`: reference, client, total, date_encaissement, mode_encaissement, facture, recu, notes, id
- `Depense`: date, compte, montant, description, id
- `_Meta` (hidden): key, value — stores `schema_version`, `revision`, `last_paiement_reference`, and settings such as `safe_mode`
- `Journal`: one `ACTION` row and its `DETAIL` rows share an `action_id` and are appended in the same atomic batch as the mutation. Older rows have no grouping metadata and are displayed individually.

**Key relationships**:
- `Prestation.nom_client` → `Client.nom`
- `Prestation.type_prestation` → `TypePrestation.nom`
- `Prestation.paiement_id` → `Paiement.reference`
- `Paiement.client` → `Client.nom`
- `Depense.compte` → `Client.nom` or `"Mon compte"`

Names act as foreign keys and must be unique (checked accent/case-insensitively). Renames cascade atomically to all referencing rows in the same transaction. Mutations target entities by stable `id`; legacy entities without an ID may fall back to their original `_rowNumber` only after persisted values are checked for staleness.

**Append behavior**: Business inserts and transaction journal rows use `appendCells` within `spreadsheets.batchUpdate`, not `values.append`; this keeps placement and related updates atomic. Field-level updates preserve unknown/custom columns, including columns beyond Z.

### Schema Migration Framework

The app uses a versioned migration system to evolve the sheet structure safely. Full documentation: `docs/schema-migrations.md`.

**Key rules for development**:
1. **Never change existing column order or names** — add new columns at the end
2. **To add a sheet/column**: Add a migration to the `MIGRATIONS` array in `googleSetup.ts`, update `createSpreadsheet()` for new setups, update types and sheet service
3. **Migrations must be idempotent** — check before modifying, so they can safely retry on failure
4. **Version is tracked in `_Meta` sheet** — only pending migrations run, not all of them every session

### PDF Generation Flow

**Facture/Reçu generation** (`googleDocs.ts`):
1. Copy template from `Modeles/` folder
2. Find/create year subfolder (e.g., `Factures/2026/`)
3. Replace all template placeholders (`{{VARIABLE}}`) with actual data
4. Export document as PDF
5. Upload PDF to Drive in year folder
6. Make PDF publicly viewable (shareable link)
7. Delete temporary Google Doc
8. Return PDF URL

**Template placeholders**: See `TEMPLATE_PLACEHOLDERS` in `src/constants/index.ts` for all available variables.

## Critical Conventions

### Date Handling

**Storage format**: `YYYY-MM-DD` (ISO 8601, Google Sheets compatible)
**Display format**: `DD/MM/YYYY` (French format)

Use utilities:
- `formatDateForDisplay(isoDate)` - converts storage → display
- Input fields use type="date" which expects/returns `YYYY-MM-DD`

### Currency Formatting

**Storage**: JavaScript number (decimal); sums and equality comparisons use integer cents via `src/utils/money.ts`
**Display**: French format with space separator and € symbol (e.g., `1 234,56 €`)

Use `formatCurrency(amount)` utility for all currency displays.

### Payment Reference Generation

Format: `yymmddnnnn` (year + month + day + sequence number)
Example: `2603150001` = March 15, 2026, payment #1

Allocated by `mutations.ts` from fresh payment references and `_Meta.last_paiement_reference`, so deleting a payment never reuses its reference. The counter is updated in the same atomic transaction as the payment and prestation links.

### Entity Naming (French)

All user-facing entities use French names:
- **NOT** "Services" → use **"Prestations"**
- **NOT** "Service Types" → use **"Types de Prestation"**
- **NOT** "Payments" → use **"Paiements"**
- **NOT** "Accounting" → use **"Comptabilite"**

Variable names in code follow French business terminology (e.g., `nom_client`, `date_encaissement`, `montant_suggere`).

## Key Technical Patterns

### Responsive Design Strategy

The app uses **mobile-first** responsive design with Tailwind CSS:

- **Mobile (< 768px)**: Card-based layouts
- **Desktop (≥ 768px)**: Table-based layouts

Most pages render two views and toggle with `hidden md:block` / `md:hidden` classes. See `src/pages/Clients.tsx` for reference pattern.

### Form Validation Pattern

Forms use controlled components with real-time validation:
1. Form state in component (e.g., `ClientForm.tsx`)
2. Validation on change + on submit
3. Error messages below each field
4. Submit button disabled until valid

### Loading States

All async operations show loading states:
- `isLoading` flag in contexts
- `<Loading />` component with size variants
- Button `isLoading` prop for inline loading states

### Error Handling

Errors bubble up to `NotificationContext` for toast display:
1. Service throws error
2. Context catches → calls `notifyError(message)`
3. Toast appears with error message
4. Error logged to console

## Environment Variables

Only one required variable: `VITE_GOOGLE_CLIENT_ID`

All other IDs (spreadsheet, templates, folders) are auto-detected from Google Drive.

**Security note**: The Client ID is public by design (OAuth 2.0 implicit flow). Security is enforced by redirect URI whitelist in Google Cloud Console.

## Testing

The project uses **Vitest** + **React Testing Library** + **MSW** (Mock Service Worker). Tests live in `src/__tests__/` mirroring the source structure:

- `src/__tests__/unit/utils/` — date, currency, validator utilities
- `src/__tests__/unit/services/` — googleAuth, googleSetup, googleDocs
- `src/__tests__/components/forms/` — form component tests
- `src/__tests__/pages/` — page-level rendering/interaction tests
- `src/__tests__/integration/` — DataContext integration tests

Google API calls are mocked via MSW. Run `npx vitest run` after any code change.

## Common Gotchas

1. **localStorage is device-specific**: Config and auth tokens don't sync between devices. The app auto-detects config from Drive on new devices.

2. **Row index offset**: Google Sheets API uses 1-based rows, but app uses 0-based indexing for data rows (row 2 = index 0).

3. **Access token expiration**: Tokens expire after 1 hour. `AuthContext` checks expiration on load but doesn't auto-refresh. User must re-login.

4. **Deleting linked entities**: Cannot delete a client/type/payment with related prestations. Check relationships before delete (see `DataContext::deleteClient()`).

5. **Payment status logic**:
   - Payment is "paid" if `date_encaissement` is set
   - Prestation is "paid" if `paiement_id` is set
   - These are independent fields - a payment can exist without being encaissé

6. **PDF generation is slow**: Copying template + replacing text + exporting PDF takes 10-15 seconds. Show loading state.

7. **Schema changes require a migration**: Never modify sheet structure (add columns/sheets) without adding an entry to `MIGRATIONS` in `googleSetup.ts`. See `docs/schema-migrations.md`.

8. **Column access is by name, not position**: `googleSheets.ts` uses header-based resolution. Never use hardcoded column indices (e.g., `row[0]`) — use `getCellString(row, columns, 'nom')` instead.

9. **Safe mode audits run after the first successful load per spreadsheet and after every mutation**: Every DataContext mutation must call `auditAfterChange()` in its `finally` block (fire-and-forget, do not await). The setting is stored in the `_Meta` sheet under key `safe_mode` (missing = ON). Audits read unformatted cells and check text-stored amounts, cells beyond header width, missing/duplicate IDs, prestation/payment date order, payment reference format and counter consistency, duplicate/unknown headers, schema version, and duplicate payment `AJOUT` journal entries.

## Development Workflow

1. **OAuth Setup**: Must configure Google Cloud Console with correct redirect URIs before first run
2. **First Login**: App will auto-setup Drive structure (takes ~15 seconds)
3. **Customize Templates**: After setup, edit templates in Drive (`Comptabilite/Modeles/`)
4. **Multi-device**: Login on new device automatically finds existing config

## Mobile PWA

The app is a Progressive Web App (PWA) configured via `public/manifest.json` and `public/sw.js`. Users can install it on mobile home screens. See `docs/PWA_SETUP.md` for installation guides.
