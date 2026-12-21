# FitBySuarez — Technical Reference

**Stack:** Node.js + Express, MongoDB (Mongoose), vanilla JS SPA, Tailwind CSS (CDN), Chart.js, nodemailer, bcryptjs, jsonwebtoken.

All schemas live in `server.js`. All client logic lives in `public/app.js`. Each module's HTML is a standalone fragment file under `public/` that gets fetched at runtime and injected into the SPA shell.

---

## 1. Authentication & Invite System

### User perspective
Trainer creates client accounts; clients receive a one-time invite link by email and set their own password on first visit. Returning users log in with email/password. Forgotten passwords trigger a one-hour reset link.

### Database schema — `UserSchema` (model: `User`)

| Field | Type | Notes |
|---|---|---|
| `name` | String (required) | |
| `lastName` | String | default `""` |
| `email` | String (required, unique) | |
| `password` | String (required) | bcrypt hash, cost 10 |
| `role` | String | `'client'` or `'trainer'` |
| `isFirstLogin` | Boolean | default `true`; cleared after first password change |
| `isDeleted` | Boolean | soft-delete flag |
| `inviteToken` | String | SHA-256 hash of the raw token |
| `inviteExpires` | Date | `Date.now + 7 days` |
| `resetPasswordToken` | String | SHA-256 hash of raw reset token |
| `resetPasswordExpires` | Date | `Date.now + 1 hour` |
| `profilePicture` | String | base64 data URL, stored directly in document |
| `thr`, `mahr` | Number | Target Heart Rate / Max HR, set by trainer only |
| `emailPreferences` | Object | `{ dailyRoutine: Boolean, incompleteRoutine: Boolean }` |
| `paymentHandles` | Object | `{ athMovil, venmo, paypal }` — trainer only |
| `macroSettings` | Object | `{ goal, proteinRatio, fatRatio, carbRatio, goalProtein, goalCarbs, goalFat }` |
| `equipment` | Mixed | arbitrary key-value equipment map |
| `timezone` | String | IANA tz string, default `'America/Puerto_Rico'` |
| `unitSystem` | String | `'imperial'` or `'metric'` |
| `servingUnit` | String | `'g'` or `'oz'` — food serving display preference |
| `height` | Object | `{ feet: Number, inches: Number }` |
| `weight` | Number | lbs or kg depending on `unitSystem` |
| `birthday`, `gender`, `phone`, `location` | String | optional profile fields |
| `program`, `group`, `type`, `dueDate` | String | trainer-managed client metadata |
| `hideFromDashboard` | Boolean | hides client from trainer's home dashboard |
| `createdAt` | Date | |

No extra indexes beyond the `email` unique index.

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/api/auth/login` | none | Validates bcrypt, returns 7-day JWT + user object |
| `POST` | `/api/auth/register` | none | Always returns `403` — self-registration disabled |
| `POST` | `/api/auth/forgot-password` | none | Generates 32-byte token, hashes it, stores hash, emails raw token link |
| `POST` | `/api/auth/reset-password` | none | Re-hashes incoming token, compares to stored hash, bcrypt-saves new password |
| `GET` | `/api/auth/invite-info` | none | Validates hashed invite token, returns `{ name, email }` for pre-fill |
| `POST` | `/api/auth/accept-invite` | none | Validates token, bcrypt-saves chosen password, returns JWT for auto-login |
| `POST` | `/api/auth/update-password` | `authenticateToken` | Changes password for the currently-logged-in user using `req.user.id` from JWT |
| `POST` | `/api/send-welcome` | `authenticateToken`, trainer/admin | Sends legacy welcome email with temp password (older flow, pre-invite) |

**Invite token flow in detail:** Raw 32-byte hex token is emailed as `?invite=<raw>`. The stored field holds `sha256(raw)`. On acceptance, server re-hashes the URL token and compares. The plaintext token never touches the database.

**Seeding:** On startup, `seedAdmin()` creates `fitbysuarez@gmail.com` as `role: 'trainer'` if it doesn't exist, using `process.env.ADMIN_SEED_PASSWORD`. It also seeds the default `"General"` group.

### Frontend flow

**`handleLogin(e)`** (`app.js:994`) — POSTs to `/api/auth/login`, stores `data.token` in `localStorage.auth_token` and serialized user object in `localStorage.auth_user`, then calls `router(userSession)`.

**`checkInviteToken()`** (`app.js:1162`) — On page load, checks for `?invite=` in the URL. If present, calls `GET /api/auth/invite-info` to pre-fill the setup card, then shows `setup-account-card`.

**`handleAcceptInvite(e)`** (`app.js:1190`) — POSTs token + chosen password to `/api/auth/accept-invite`. On success, stores the returned JWT and user in `localStorage`, cleans the URL with `history.replaceState`, and redirects to the appropriate dashboard after 1.5 seconds.

**`handleForgotPassword(e)`** / **`handleResetPassword(e)`** — straightforward form submits to the public password endpoints.

**`showCard(cardId)`** (`app.js:1141`) — toggles between `login-card`, `forgot-password-card`, `reset-password-card`, and `setup-account-card` by adding/removing `hidden`.

**First-login modal** (`app.js:922`) — if `user.isFirstLogin === true` for a client after login, a full-screen modal is injected into `document.body` forcing password change before any navigation works.

**`getToken()`** — `() => localStorage.getItem('auth_token')`. JWT is attached to every `apiFetch` call as `Authorization: Bearer <token>`. A `401` response triggers `localStorage.removeItem` + `location.reload()`.

### Key design decisions
- Tokens are stored in `localStorage` rather than `httpOnly` cookies. This is simpler for an SPA but means XSS could steal the token.
- Invite and reset tokens are both hashed with SHA-256 before storage, meaning the server never stores the raw secret — a database breach does not expose working tokens.
- Public registration is permanently disabled (`POST /api/auth/register` returns `403`); all accounts are trainer-provisioned.

### Known limitations
- `profilePicture` is stored as a base64 string inside the User document. Large images will bloat MongoDB document size (max 16 MB per document). Consider migrating to an object store (S3, Cloudinary) and storing only a URL.
- JWT expiry is 7 days with no refresh mechanism. A user whose token expires mid-session is forced to re-login without warning beyond the auto-reload.
- `isFirstLogin` check for clients also triggers on old invite-token accounts that were never fully set up (edge case).

---

## 2. Client Management

### User perspective
The trainer sees a searchable/filterable table of all clients. They can add a client (which triggers an invite email), edit profile fields (program, group, payment due date, physical stats, equipment), and soft-delete clients.

### Database schema
Uses the same `User` document described in section 1. Relevant trainer-managed fields: `program`, `group`, `type`, `dueDate`, `isActive`, `isDeleted`, `hideFromDashboard`, `height`, `weight`, `birthday`, `gender`, `phone`, `location`, `timezone`, `unitSystem`, `emailPreferences`, `thr`, `mahr`, `equipment`.

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/clients` | trainer | Returns all `role:'client'` where `isDeleted != true`, sorted by `createdAt -1` |
| `POST` | `/api/clients` | trainer | Creates client + invite token; sends invite email; fires `client_created` notification |
| `PUT` | `/api/clients/:id` | trainer | Full document update; fires `program_assigned` notification on program change |
| `POST` | `/api/clients/:id/resend-invite` | trainer | Regenerates a fresh 7-day invite token and re-sends email |
| `DELETE` | `/api/clients/:id` | trainer | Soft-delete: sets `isDeleted: true` |
| `GET` | `/api/me` | any authenticated | Returns the logged-in user's own profile (strips password fields) |
| `PUT` | `/api/me` | any authenticated | Updates own safe fields; trainer can also update `paymentHandles` |
| `GET` | `/api/equipment` | any authenticated | Returns `req.user.equipment` |
| `PUT` | `/api/equipment` | any authenticated | Saves equipment map for the logged-in user |

### Frontend flow

**`fetchClientsFromDB()`** (`app.js:175`) — called during `loadData()`, populates `mockClientsDb` (module-level array). After fetch, calls `window.renderClientsTable()` if it exists.

**`window.renderClientsTable()`** (`app.js:3115`) — iterates `mockClientsDb`, renders an HTML table row per client with name, program, group, type, due date, and action buttons. Exposed on `window` so it can be called from within the clientes module after it loads.

**`window.openClientProfile(clientId)`** (`app.js:1431`) — looks up the client in `mockClientsDb` (loose `==` comparison to handle string/ObjectId mismatch), calls `updateContent()` with the full calendar/tab layout, and triggers `loadClientWorkoutsToCalendar(clientId)`.

**`window.deleteClient(id)`** (`app.js:2831`) — calls `showConfirm()`, then `DELETE /api/clients/:id`. On success, splices client from `mockClientsDb` and calls `renderClientsTable()`.

**`showInviteResultModal(savedClient, email, sendInvite)`** (`app.js:2850`) — displayed after `POST /api/clients` succeeds; shows the invite link (copyable) and email delivery status.

**`populateTimezones()`** (`app.js:1307`) — builds grouped `<optgroup>` elements for a timezone `<select>` covering all Americas and Europe.

**`renderGroupOptions()`** (`app.js:1399`) — fills the group `<select>` from `mockGroupsDb`.

**`renderProgramOptions(selectedValue)`** (`app.js:1412`) — fills the program `<select>` from `mockProgramsDb`, pre-selecting `selectedValue` when editing.

### Key design decisions
- `mockClientsDb` is a client-side cache. All mutations (add/edit/delete) go to the API first; on success the local array is updated and the table re-rendered. This avoids a full re-fetch on every change.
- Loose `==` comparison in `openClientProfile` is intentional: MongoDB `_id` is an object when returned by Mongoose but sometimes a string in cached data.
- Soft-delete keeps historical data (workout logs, nutrition logs, etc.) intact.

### Known limitations
- No pagination on the clients table. Large rosters (>500 clients) will cause sluggish renders.
- `mockClientsDb` is not re-synced if another trainer session modifies data concurrently.
- Equipment is stored as a schemaless `Mixed` field — no enforced structure or enum for equipment types.

---

## 3. Workout Calendar & Program Builder

### User perspective
The trainer views a continuous infinite-scroll calendar for each client. They can add workouts (or rest days) to any date, edit exercises, copy/paste single days or multi-day ranges, and apply saved programs to a client's calendar. Clients see their own calendar and can mark workouts complete, missed, or submit an RPE rating.

### Database schemas

**`ClientWorkoutSchema`** (model: `ClientWorkout`)

| Field | Type | Notes |
|---|---|---|
| `clientId` | ObjectId (ref: User, required) | |
| `date` | String (required) | `YYYY-MM-DD` |
| `title` | String | default `"Workout"` |
| `isRest` | Boolean | true for rest/active-rest days |
| `restType` | String | `'rest'` or `'active_rest'` |
| `warmup` | String | text instructions |
| `warmupVideoUrl` | String | YouTube/Vimeo URL |
| `cooldown` | String | text instructions |
| `exercises` | Array | `{ id: Number, name, instructions, videoUrl, isSuperset: Boolean, isComplete: Boolean, results: String, rpe: Number(1–10) }` |
| `rpe` | Number (1–10) | Session-level Rate of Perceived Exertion (whole workout), submitted by client |
| `isComplete` | Boolean | |
| `isMissed` | Boolean | |
| `sourceProgramId` | ObjectId (ref: Program) | **Provenance**: the program this day was pushed from. `null` = a manually-added standalone day, which auto-sync never touches. |
| `sourceWeek` | Number | 0-based week index in the program grid this day came from |
| `sourceDayNum` | Number | 1–7 day-of-week slot in the program grid |
| `manualEdit` | Boolean | Set true once a trainer hand-edits this client's day after assignment, so a program re-sync preserves the custom version |
| `createdAt`, `updatedAt` | Date | |

Indexes: `{ clientId: 1, date: 1 }` unique (one workout per client per day); `{ clientId: 1, sourceProgramId: 1 }` (fast lookup during program re-sync).

**`ProgramSchema`** (model: `Program`)

| Field | Type | Notes |
|---|---|---|
| `name` | String (required) | |
| `description` | String | |
| `tags` | String | default `"General"` (freeform label) |
| `weeks` | Array | `[{ weekNumber: Number, days: Map<String, Mixed> }]` |
| `clientCount` | Number | informational, not auto-updated |
| `createdBy` | String | default `"trainer"` |
| `createdAt`, `updatedAt` | Date | |

`weeks[].days` is a Mongoose `Map` of `Mixed`. Keys are day identifiers (e.g. `"1"`, `"2"`), values are day objects with exercises, warmup, cooldown, etc. `program.markModified('weeks')` must be called before `save()` because Mongoose cannot auto-detect deep changes inside `Map<Mixed>`.

**`UserSchema.assignedProgram`** (the live program↔client link)

| Field | Type | Notes |
|---|---|---|
| `programId` | ObjectId (ref: Program) | The program currently assigned to this client; `null` = none |
| `startDate` | String | `YYYY-MM-DD` that grid index `anchorOffset` mapped to at assignment |
| `anchorOffset` | Number | Global grid index (`week*7 + (day-1)`) anchored to `startDate` |

This record is what makes auto-sync possible: a client is only re-synced when `assignedProgram.programId` matches the edited program. The date for any grid slot is recomputed as `startDate + (week*7 + (day-1) - anchorOffset)` days — identical to the original assignment mapping in `pushProgramToCalendar`.

**`WorkoutLogSchema`** (model: `WorkoutLog`) — legacy per-exercise completion log

| Field | Type | Notes |
|---|---|---|
| `clientId` | ObjectId | |
| `date` | String | |
| `programName` | String | |
| `exercises` | Array | `{ name, completed: Boolean, notes }` |
| `isComplete` | Boolean | |

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/client-workouts/:clientId` | any | All workouts for client, sorted `date: 1` |
| `GET` | `/api/client-workouts/:clientId/:date` | any | Single workout for a specific date |
| `POST` | `/api/client-workouts` | any | Upsert workout (findOneAndUpdate on `{clientId, date}`); fires `workout_completed` notification if caller is a client. Accepts `sourceProgramId`/`sourceWeek`/`sourceDayNum` to tag a program-pushed day; a trainer POST **without** those fields sets `manualEdit: true` to protect the day from later re-sync |
| `PATCH` | `/api/client-workouts/:clientId/:date` | any | Partial update (`$set`); fires `rpe_submitted`, `workout_completed`, or `workout_missed` notifications on state transitions. A **trainer** PATCH touching prescription fields (title/exercises/warmup/cooldown/rest) sets `manualEdit: true` |
| `DELETE` | `/api/client-workouts/:clientId/:date` | trainer | Deletes a workout day |
| `GET` | `/api/programs` | any | All programs, sorted `createdAt: -1` |
| `POST` | `/api/programs` | trainer | Creates new program |
| `PUT` | `/api/programs/:id` | trainer | Full program update; calls `markModified('weeks')`. **When `weeks` is included, auto-syncs the new content to every client with this program assigned** (see Program → Calendar Sync below). Returns `{ ...program, _sync }` where `_sync = { clients, updated, created, removed }`. |
| `DELETE` | `/api/programs/:id` | trainer | Deletes program |
| `PUT` | `/api/clients/:clientId/assigned-program` | trainer | Records (or clears, when `programId` is null) the `assignedProgram` link. Called automatically by `pushProgramToCalendar` after a program is pushed. |
| `POST` | `/api/log` | any | Legacy workout log upsert (exercise-level completion) |
| `GET` | `/api/log/:clientId` | any | All legacy workout logs for client |

Notification transitions use a "read before write" pattern: the PATCH handler fetches the document's `isComplete` and `isMissed` values before applying the update, so notifications only fire on a real state change (not on re-sends of the same state).

### Frontend flow

**`generateContinuousCalendar(client)`** (`app.js:4760`) — called by `openClientProfile`. Renders a year-long (or more) grid of day cells as static HTML. Each cell has `id="day-YYYY-MM-DD"` and a `.content-area` div that workout cards are injected into.

**`loadClientWorkoutsToCalendar(clientId)`** (`app.js:1569`) — fetches `GET /api/client-workouts/:clientId`, then for each workout finds the matching `#day-YYYY-MM-DD` cell and injects either a rest badge or a collapsible workout card. Stores workouts in `window._calendarWorkouts` keyed by date string.

**`openWorkoutEditor(dateStr)`** (`app.js:4989`) — opens the orange slide-in editor panel. Fetches existing workout for that date, populates `editorExercises`, `editorWarmup`, `editorWarmupVideoUrl`, `editorCooldown`, `editorWorkoutTitle`, `editorIsComplete`, `editorIsMissed`. Starts `editorAutosaveInterval` (debounced periodic save).

**Editor state variables** (module-level in `app.js`):
- `editorExercises: []` — current list of exercises in the editor
- `editorDateStr: ""` — date currently being edited
- `editorWarmup: ""`, `editorWarmupVideoUrl: ""`, `editorCooldown: ""`
- `editorWorkoutTitle: ""`
- `editorIsDirty: boolean` — dirty flag to suppress unnecessary saves
- `editorAutosaveInterval` — `setInterval` handle for autosave
- `editorIsComplete: boolean`, `editorIsMissed: boolean`
- `currentEditorExId` — exercise index being edited for video/history
- `copiedWorkoutData` — single-day copy/paste buffer
- `copiedMultiDayData` — multi-day copy buffer with relative date offsets
- `selectedCopyDays: Set` — days selected via checkbox for multi-day copy

**Copy/paste:** Single day copy stores the serialized workout object. Multi-day copy collects all checked days, computes relative offsets from the earliest selected date, and on paste shifts all workouts by `(targetDate - anchorDate)` days.

**`pushProgramToCalendar(prog, clientId, startDateStr, opts)`** (`app.js`) — iterates the program's weeks/days grid and POSTs each content day to `/api/client-workouts`, mapping grid slot → date (`startDate + globalIndex - anchorOffset`). Each POST carries `sourceProgramId`/`sourceWeek`/`sourceDayNum` for provenance. After pushing, it records the live link via `PUT /api/clients/:clientId/assigned-program` so future program edits auto-sync. `opts.selectedKeys` supports partial assignment (start a client mid-program). `pushSingleDay` assigns one day to a chosen date and is intentionally left unlinked (manual).

**Program builder** (`programas_content.html`) — separate module loaded into `mainContentArea`. The builder mutates `currentProgramId` and `mockProgramsDb[idx]`. On save it calls `PUT /api/programs/:id` with the full weeks array.

### Per-exercise RPE

Alongside the session-level `rpe`, each entry in `exercises[]` carries its own `rpe` (1–10), logged by the client next to that exercise's results.

- **Client UI (web):** in the workout detail modal, under each exercise's "Mis resultados" there's an "Esfuerzo (RPE)" row of 10 colour-coded buttons (green 1–3 → red 9–10) plus a live `7/10 · Muy difícil` label. Tapping the active number clears it. It saves through the **same debounced PATCH as results** (`scheduleResultsSave`), since both live on the `exercises` array — no extra endpoint.
- **Client UI (mobile):** the same control in `hoy.tsx` under each exercise's results, saved optimistically via `saveExerciseRpe` (reverts with `load()` if the PATCH fails).
- **Trainer UI:** the client's rating shows as a read-only colour-coded `N/10` badge under that exercise's results box in the workout editor.
- **No notification.** Only the session-level `rpe` fires `rpe_submitted`; per-exercise ratings would flood the feed.

> ⚠️ **Two traps this feature exposed — both worth remembering.**
> 1. **Mongoose strips unknown sub-schema fields.** The PATCH `$set`s the whole `exercises` array, so `rpe` silently vanished until it was added to the `exercises` sub-schema in `ClientWorkoutSchema`. Adding a field to a nested array requires a schema change, not just a client change.
> 2. **A save that rebuilds an array destroys everything it doesn't copy.** `performWorkoutSave` maps `editorExercises` into a fresh object list, and it omitted `rpe` *and* `isComplete` — so a trainer saving a day wiped the client's per-exercise ratings and completion ticks (a pre-existing bug for `isComplete`). Both are now carried through explicitly. Whenever a whole array is replaced on save, audit every field that some *other* actor writes.

### Program → Client Calendar Sync
When a trainer edits a program (e.g. turning a 3-day program into 4 days), the change propagates automatically to every client who has that program assigned. Implemented server-side in `syncProgramToClients(program, todayStr)` (`server.js`), called from `PUT /api/programs/:id` only when `weeks` is part of the update (a rename never moves days, so it skips the sync).

**How a client is matched:** `User.find({ 'assignedProgram.programId': program._id })`. Each client's `assignedProgram.startDate` + `anchorOffset` recompute the calendar date of every program grid slot.

**The "today" cutoff** is the trainer's local date, sent on every request via the `X-Client-Date` header (set in `apiFetch`) and validated server-side. This keeps the "future only" rule aligned with what the trainer sees, regardless of server timezone.

**Sync rules (chosen with the trainer):**
1. **Future only.** Days whose computed date is before today are never modified.
2. **Update in place.** A future program day that already exists in the calendar is overwritten with the new content — *unless* it is "protected."
3. **Add new days.** A newly-filled grid slot is created on its mapped date, but only if no workout already occupies that date (a manual day is never clobbered).
4. **Remove dropped days.** A grid slot emptied/removed from the program is deleted from the calendar — only if future and not protected.
5. **Protected days are never touched:** `isComplete`, `isMissed`, `manualEdit`, any `rpe`, or any logged exercise `results`/`isComplete`. This is what preserves a trainer's manually-added or hand-edited days, and anything the client already engaged with. See `isProtectedWorkout(w)`.

The mapping/content helpers (`addDaysStr`, `dayHasContent`, `programDayToWorkout`) mirror the client-side `pushProgramToCalendar` so an assigned day and a re-synced day are byte-for-byte equivalent. The save UI shows a toast (`notifyProgramSync`) summarizing `{ clients, updated, created, removed }`.

### Import a routine from text ("Importar rutina")

A trainer can paste a plain-text routine (e.g. a ChatGPT/Gemini answer) and have it converted into program days. All client-side — no server changes, no AI call — because the format is deterministic enough to parse with regex.

**Entry point:** the `#import-routine-btn` in the builder toolbar → `openImportRoutineModal()` (`app.js`). The modal has a textarea, an **Analizar** step (`renderImportPreview()`), a preview, and **Importar** (`importParsedRoutine()`).

**Parser — `parseRoutineText(text)`** returns `{ programTitle, days: [{ dayNum, name, isRest, isActiveRest, exercises }] }`, where each exercise matches the builder's shape `{ name, stats, video, isSuperset, supersetHead }`. Parsing rules, in order:
- **Day headers**: a line matching `Día N:` / `Day N -` / `## Día N` (flexible separators, optional `#`/`**`). `N` is the routine day number; rest/active-rest are detected by keywords in the title.
- **Exercise lines**: numbered or bulleted (`1.`, `1)`, `-`, `*`, `+`).
  - **Names = the `**bold**` segments.** This is the key trick: it keeps a name like `DB Man-Makers (Push-up + Row + Squat Clean + Press)` intact instead of splitting on the inner `+`. Only if there are no bold markers does it fall back to splitting the pre-parenthesis text on ` + `.
  - Two or more names on one line → a **superset group**: the first is the head (`isSuperset:false`, `supersetHead:true`), the rest are `isSuperset:true`. This is exactly what `saveRoutine` expects and what the connector rows render from.
  - **Stats** = the first `(...)` after bold names and italic `*(nota)*` annotations are stripped (so a trailing note like `*(Superset de fuerza superior)*` doesn't get mistaken for stats). A shared `N sets x` prefix is detected and, when the number of ` / `-separated parts equals the number of exercises, each exercise gets `prefix + itsPart` (so `4 sets x 12 reps / 12 reps lentas` → head `4 sets x 12 reps`, partner `4 sets x 12 reps lentas`).
- Text before the first `Día N` header (intro paragraphs, bullet lists) is ignored; `---` rules and blank lines are skipped. The first `# H1` becomes a *suggested* `programTitle` shown in the preview but never auto-applied (the program keeps its name).

**Import — `importParsedRoutine()`**: maps each `dayNum` → `{ weekIndex, daySlot }` via `dayNumToSlot` (7-day grid; `Día 8` wraps to week 2 day 1), creates weeks as needed, and writes each day. A checkbox controls whether occupied slots are overwritten or skipped; existing `nutrition` on a slot is always preserved. Then one `PUT /api/programs/:id` + `renderProgramBuilder`. Verified end-to-end (parse → preview → import → persisted superset flags) against the real API.

### Why a program edit may not reach a client (auto-sync coverage)

`syncProgramToClients` finds its targets with `User.find({ 'assignedProgram.programId': program._id })`. A client is therefore only auto-synced if they carry that **link**. Clients assigned before the link existed have only the legacy `User.program` **name string**, so every program edit silently skips them.

Two things make that reachable rather than invisible:
- **`GET /api/programs/:id/assignment-status`** (`server.js`) returns `{ linked[], unlinked[] }` — `linked` = clients whose `assignedProgram.programId` matches; `unlinked` = clients whose `User.program` equals the program *name* but who have no link.
- **The builder banner** (`renderProgramSyncStatus`, rendered into `#program-sync-status` at the end of `renderProgramBuilder`) shows a green line when everyone is covered, or an amber warning naming the unlinked clients with a **Vincular ahora** button that opens the assign-program modal. `notifyProgramSync` also warns after a save — importantly it now fires *even when zero clients synced*, since a program whose clients are all unlinked previously saved in complete silence and looked broken.

**Why re-assigning is the fix (and a backfill isn't).** Restoring only the link is not enough: the sync matches a client's existing days by `sourceProgramId`/`sourceWeek`/`sourceDayNum`, and it refuses to overwrite a date it didn't create. Legacy days have `sourceProgramId: null`, so a link-only backfill would match nothing *and* skip every occupied date — a no-op. Re-assigning via `pushProgramToCalendar` writes both the per-day provenance and the `assignedProgram` link (plus the `startDate`/`anchorOffset` anchor, which cannot be inferred from legacy data), which is why it's a one-time manual step per client rather than a migration script.

### Copy a program day onto a client's calendar (cross-context paste)

The copied-day clipboard is **app-wide**, so a day copied in the builder can be pasted onto a client's calendar:
- `copiedProgramDayData` is no longer cleared when leaving the builder or opening another program — only by **Terminar**, or by copying something else. `copiedProgramDaySource` remembers `{weekIdx, dayNum}` for title fallbacks.
- **One clipboard at a time:** copying a program day clears the calendar's own clipboards (`copiedWorkoutData` / `copiedMultiDayData` + their sessionStorage keys), and the calendar's copy handlers call `clearProgramClipboard()`. So the calendar's **Pegar** always pastes whatever was copied last.
- The calendar paste handler (`handleCalendarAction`, `action === 'paste'`) checks `copiedProgramDayData` first and delegates to the existing **`pushSingleDay`** — which already maps the program-day shape to the workout shape (`stats`→`instructions`, `video`→`videoUrl`, superset flags preserved) and pushes the day's nutrition targets. It confirms before overwriting an occupied date, repaints the cell from the saved record, and **keeps the clipboard** so one routine can be dropped onto several dates.

### Copy a day to many days (multi-paste)

The builder's per-day **Copiar/Pegar** was one-shot: copying a day set `copiedProgramDayData`, and the first paste cleared it. It's now a **persistent clipboard** so a day can be pasted into as many slots as needed:
- Copy stores the day and shows a floating chip (`#program-clipboard-chip`, rendered by `renderProgramClipboardChip()` inside `syncCopyPasteButtons()`); every cell flips to **Pegar**.
- Paste **no longer clears** the clipboard. `renderProgramBuilder()` calls `syncCopyPasteButtons()` at the end, so cells stay in Pegar mode across the post-save re-render.
- The chip's **Terminar** button (`clearProgramClipboard()`) is the explicit exit; the clipboard also clears on leaving the builder (`back-to-program-list`) or opening a different program (`openProgramBuilder`).
- **Adding a week keeps the clipboard armed.** `addWeekToCalendar` builds its seven cells through `renderDayCell`, which always emits them in **Copiar** mode. With a day on the clipboard that was backwards: the week you added *in order to paste into it* was the one week you could not paste into. `addWeekToCalendar` now calls `syncCopyPasteButtons()` itself after appending the week, rather than leaving it to the call sites, so no future caller can forget.

### Key design decisions
- `ClientWorkout` uses a `{ clientId, date }` unique index. Upserting with `findOneAndUpdate + upsert: true` means the trainer can overwrite a day without checking existence first.
- Programs store days as `Map<String, Mixed>` to allow arbitrary day numbering without enforcing a fixed 7-day week.
- **The Activo/Inactivo status filter is the user's, not the code's.** `toggleClientStatus` / `toggleTrainerStatus` used to force the filter back to **Todos** after a toggle so the row could never silently vanish. That traded a small confusion for a bigger one: reactivating a returning client is done *from* Inactivos, so the trainer was thrown back to the full list after every single one. The filter now stays exactly where it was put, and when the row drops out of the current view the toast says so (`Ya no aparece en «Inactivos».`) — the information is delivered in words instead of by moving the user.

> ⚠️ **Mongoose Map serialization gotcha (fixed).** Because `days` is a `Map`, how a Program document is turned into JSON matters. Mongoose's `toJSON()` defaults to `flattenMaps: true` (Map → plain object), but `toObject()` defaults to `flattenMaps: false` (stays a `Map`). `res.json(doc)` calls `toJSON()` so it's fine — but the program **PUT** handler built its response with `{ ...program.toObject(), _sync }`. Spreading into a plain object hid the doc from Express's `toJSON` path, and `JSON.stringify` turns a raw `Map` into `{}`. Net effect: the DB saved correctly, but the PUT **response** came back with every day wiped. The client caches that response into `programsCache`, so reopening the editor showed an empty day, and the next save PUT the emptied cache back — erasing previously-saved days. Fix: `program.toObject({ flattenMaps: true })` in the PUT response (`server.js`, `PUT /api/programs/:id`). Lesson: when a response is built by spreading `.toObject()` rather than handing Express the raw document, you lose the `toJSON` transform — pass `flattenMaps: true` (and any other transform you rely on) explicitly.
- The calendar is pre-rendered as static HTML; workouts are overlaid after a separate async fetch. This gives instant visual structure while data loads.
- Autosave in the editor uses a dirty flag (`editorIsDirty`) to avoid unnecessary API calls on every keystroke.

### Known limitations
- `WorkoutLog` (the legacy per-exercise log) and `ClientWorkout` are two parallel models with overlapping purposes. The newer `ClientWorkout` model supersedes `WorkoutLog` but both exist.
- No server-side validation that `exercises[].videoUrl` is a real YouTube/Vimeo URL.
- The program `clientCount` field is never auto-updated when a program is assigned or unassigned.
- Calendar is generated for a fixed date range client-side; very old or future dates outside that range won't have day cells.
- **Program auto-sync only applies to assignments made after the feature shipped.** Clients assigned earlier have no `assignedProgram` link (nor `sourceProgramId` on their days), so they won't auto-update until the program is re-assigned to them once.
- Auto-sync assumes program days map to consecutive calendar dates via the grid anchor. Single-day assignments (`pushSingleDay`) are intentionally left unlinked (treated as manual) and never auto-sync.
- A program edit re-syncs on every save of the day grid; with many assigned clients this is several DB writes per save (acceptable at current scale, not batched).

---

## 4. Exercise Library

### User perspective
The trainer manages a shared library of exercises with video URLs, categories (muscle groups), and instructions. All authenticated users can search the library; only the trainer can create or update exercises.

### Database schema — `ExerciseSchema` (model: `Exercise`)

| Field | Type | Notes |
|---|---|---|
| `name` | String (required, unique) | case-insensitive uniqueness enforced at route level via regex upsert |
| `videoUrl` | String | YouTube/Vimeo URL |
| `category` | `[String]` | default `["General"]`; values from the 18-item `muscleGroups` array |
| `instructions` | String | |
| `lastUpdated` | Date | |

No explicit indexes beyond the unique `name` constraint.

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/library` | any | All exercises sorted `name: 1` |
| `POST` | `/api/library` | trainer | Upsert by case-insensitive name regex; updates `videoUrl`, `category`, `lastUpdated` |

There is no `DELETE` route for exercises. Removing exercises requires direct DB access.

### Frontend flow

**`fetchLibraryFromDB()`** (`app.js:188`) — called during `loadData()`, populates `globalExerciseLibrary` (module-level array). This array is used for autocomplete everywhere exercises are entered.

**`muscleGroups`** constant (`app.js:141`) — `["Pecho", "Espalda", "Piernas", "Quadriceps", "Femorales", "Tibiales", "Pantorrillas", "Glúteos", "Triceps", "Biceps", "Hombros", "Antebrazos", "Empuje", "Halón", "Abdomen", "Espalda Baja", "Calentamientos", "Cardio"]`

**Autocomplete** — Exercise name inputs use a `datalist`/suggestion div powered by filtering `globalExerciseLibrary` on keyup. When the trainer types in the workout editor, matching exercises from the library autofill name, video URL, and instructions.

**Library module** (`library_content.html`) — loaded into `mainContentArea` when the trainer navigates to the library. The module's init function reads `globalExerciseLibrary` to render the table, and on save calls `POST /api/library`.

### Key design decisions
- Upsert-on-name means saving an exercise with an existing name updates it rather than creating a duplicate.
- `category` is stored as an array of strings (not ObjectIds), keeping the schema simple at the cost of no referential integrity on category names.

### Known limitations
- No delete endpoint — stale or incorrect exercises can only be removed via MongoDB shell.
- `globalExerciseLibrary` is loaded once on app startup and never refreshed unless the page reloads. A trainer adding an exercise in one tab won't see it in another tab's autocomplete until refresh.
- Video URLs are stored as-is with no validation or embed conversion.

---

## 5. Nutrition Tracking

### User perspective
Clients log daily meals organized into named meal groups (Breakfast, Lunch, etc.) by searching foods with auto-complete. The app shows macro totals (calories, protein, carbs, fat, water) against configurable goals, with progress bars. The trainer can view a client's nutrition history from the client profile's Nutrition tab.

### Database schema — `NutritionLogSchema` (model: `NutritionLog`)

| Field | Type | Notes |
|---|---|---|
| `clientId` | ObjectId (required) | |
| `date` | String (required) | `YYYY-MM-DD` |
| `calories` | Number | daily total |
| `protein` | Number | grams |
| `carbs` | Number | grams |
| `fat` | Number | grams |
| `water` | Number | oz |
| `notes` | String | |
| `mood` | String | |
| `meals` | Mixed | nested structure: `{ [mealName]: { foods: [{ name, calories, protein, carbs, fat, serving, servingUnit }] } }` |
| `createdAt` | Date | |

Index: `{ clientId: 1, date: -1 }`.

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/nutrition-logs/:clientId` | any | Last 100 logs sorted `date: -1` |
| `POST` | `/api/nutrition-logs` | any | `findOneAndUpdate + upsert`; only updates provided fields via `$set`; fires `nutrition_logged` notification if caller is a client |
| `DELETE` | `/api/nutrition-logs/:logId` | trainer or owning client | Deletes a specific log by its `_id` |
| `GET` | `/api/food-search` | any | Searches local `LOCAL_FOODS` database first; supplements with USDA FoodData Central API if < 4 local matches |

**Food search detail:** The `GET /api/food-search?q=<query>` handler normalizes accented characters via `normalizeStr(s)` (Unicode NFD decomposition + combining mark strip), scores matches (starts-with = 2, contains = 1), and returns up to 8 local results. If fewer than 4 local matches are found, it calls the USDA API (`DEMO_KEY` — rate limited) for `Foundation` and `SR Legacy` food types, requesting nutrient IDs 1008 (energy), 1003 (protein), 1005 (carbs), 1004 (fat). Results are merged, de-duplicated by normalized name, and capped at 12 items total. A timeout of 8 seconds is set via `AbortSignal.timeout(8000)`.

**`LOCAL_FOODS` constant** — ~85 common Spanish-named foods with fields `{ name, brand, serving (g), cal100, p100, c100, f100 }`. Values are per 100g; `serving` is the typical serving size in grams.

### Frontend flow

**`initClientNutrition()`** (`app.js:6901`) — entry point for the client nutrition module (`client_nutricion.html`). On init it:
1. Fetches the client's latest `BodyMeasurement` and `GET /api/me` in parallel.
2. Calls `renderMacroCalculator(wrapper, { weight, bodyFat, macroSettings }, null, true)` to show read-only TDEE estimates.
3. Fetches `GET /api/nutrition-logs/:id` and calls `buildFoodHistory()` to populate a local `foodHistory` array for autocomplete from past meals.
4. Applies the serving unit preference from `localStorage.nutriServingUnit` (warm cache) then overwrites with `me.servingUnit` from the API.

**Date navigation** — `#nutri-date` input is wired so any change calls `loadNutritionForDate(dateStr)`, which searches the cached logs array for a matching entry or initializes an empty `mealsData` state.

**Meal state** — `mealsData` is an array of meal objects `{ name, foods: [] }`. Each food has `{ name, calories, protein, carbs, fat, serving, servingUnit }`. Totals are recomputed on every mutation by iterating `mealsData`.

**Saving** — `#save-nutrition-btn` click calls `POST /api/nutrition-logs` with the full `meals` structure and computed totals. The route uses `$set` so only the fields sent in the body are overwritten.

**Macro goal editing** — `#toggle-goals-btn` reveals `#goals-edit-row` with protein/carbs/fat gram inputs. On change these are persisted via `PUT /api/me` with `{ macroGoals: { goalProtein, goalCarbs, goalFat } }`. The server dot-notation update only touches `macroSettings.goalProtein`, `macroSettings.goalCarbs`, `macroSettings.goalFat`.

**`loadClientNutrition(clientId)`** (`app.js:2364`) — trainer-side view loaded in the Nutrition tab of the client profile. Fetches and renders the client's log history as a read-only table with macro totals per day.

**Serving unit toggle** — `#nutri-unit-toggle` toggles `servingUnit` between `'g'` and `'oz'`. The active value is persisted to `localStorage.nutriServingUnit` and synced to the server via `PUT /api/me { servingUnit }`.

### Key design decisions
- `meals` is stored as `Mixed` (schemaless) to allow arbitrary meal names and food lists without pre-defining a schema.
- Food search hits the local database first to avoid USDA API rate limits and latency on common foods.
- USDA's `DEMO_KEY` is used — it is rate-limited to 30 requests/minute per IP. This should be replaced with a real API key for production.
- `$set` partial update in `POST /api/nutrition-logs` means a client logging water does not accidentally overwrite a meal they logged earlier in the same day.

### Personal Food Library

**Schema — `PersonalFoodLibrarySchema`** (model: `PersonalFoodLibrary`)

| Field | Type | Notes |
|---|---|---|
| `clientId` | ObjectId (required, indexed) | Owner of the personal library entry |
| `name` | String (required) | Food name |
| `calories` | Number | default 0 |
| `protein` | Number | default 0 |
| `carbs` | Number | default 0 |
| `fat` | Number | default 0 |
| `servingSize` | Number | default 100 (typically grams) |
| `servingUnit` | String | default `'g'` (e.g., `'g'`, `'oz'`, `'portions'`) |
| `timesUsed` | Number | default 1; increments each time the food is re-saved (self-learning) |
| `submittedToCommunity` | Boolean | default false; true if submitted to shared `FoodLibrary` |
| `communityFoodId` | ObjectId (ref: FoodLibrary) | Points to the community entry if submitted |
| `createdAt` | Date | |
| `updatedAt` | Date | |

Indexes: `{ clientId: 1, createdAt: -1 }` (list sorted by newest), `{ clientId: 1, name: 1 }` (unique per client; upsert on name collision increments `timesUsed`).

**Backend routes**

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/personal-foods?sort=recent\|frequent` | any | Lists client's personal foods; `sort=frequent` orders by `timesUsed` (most-used first) |
| `POST` | `/api/personal-foods` | any | Upsert: if food exists (by clientId + name), increment `timesUsed`; else create new. Used when client saves a logged food to their library |
| `PUT` | `/api/personal-foods/:id` | any | Edit name/macros/serving info; ownership guard ensures `clientId` matches |
| `DELETE` | `/api/personal-foods/:id` | any | Remove from personal library; ownership guard |
| `POST` | `/api/personal-foods/:id/submit-community` | any | Submit entry to shared `FoodLibrary`; deduplicates by `nameNorm` (normalized name). Sets `submittedToCommunity: true` and stores `communityFoodId` link. Returns `{ ok, communityFoodId }` |

**Frontend flow**

**`loadPersonalFoods()`** (`app.js`) — on nutrition module init, fetches `GET /api/personal-foods?sort=frequent` in parallel with saved meals. Populates `personalFoods` array and calls `_renderPersonalFoodsList()`.

**`_renderPersonalFoodsList()`** — renders "Mis alimentos" chip section below "Mis combinaciones". Each chip shows food name + calorie count; tap to add to current meal; pencil icon to edit; share icon to submit to community.

**`_addPersonalFoodToMeal(foodId)`** — when client taps a personal food chip, adds it to the selected meal slot and saves via `POST /api/nutrition-logs`.

**`_editPersonalFood(foodId)`** — opens edit modal with name/calorie/macro inputs. Save button calls `PUT /api/personal-foods/:id`; delete button calls `DELETE /api/personal-foods/:id` with confirmation.

**`_submitPersonalFoodToCommunity(foodId)`** — calls `POST /api/personal-foods/:id/submit-community`; on success, marks the chip with "✓ Enviado" badge and disables re-submission.

**Food search modal enhancement** — Added "Mis alimentos" tab (conditional, shows only if `personalFoods.length > 0`). Displays personal foods in scrollable list; tap a food to pre-fill the entry form for quick reuse.

**Save-to-library checkbox** — food edit modal includes checkbox "Guardar a Mis alimentos". When checked and food is saved, `POST /api/personal-foods` is called (non-blocking; fires after `POST /api/nutrition-logs`).

### Community Food Library

**Schema — `FoodLibrarySchema`** (model: `FoodLibrary`) — shared, read-only per-user

| Field | Type | Notes |
|---|---|---|
| `name` | String (required) | Food name as submitted |
| `nameNorm` | String (required, unique) | Accent-stripped lowercase for dedup |
| `calories` | Number | default 0 |
| `protein` | Number | default 0 |
| `carbs` | Number | default 0 |
| `fat` | Number | default 0 |
| `timesUsed` | Number | default 1; increments when re-submitted (dedup by nameNorm) |
| `createdAt`, `updatedAt` | Date | |

Index: `{ nameNorm: 1 }` unique.

**Usage** — When client searches for foods (`GET /api/food-search`), community library results are merged with local DB. When a personal food is submitted via `/api/personal-foods/:id/submit-community`, the backend checks if a matching `nameNorm` exists; if yes, increments `timesUsed`; else creates new entry. The community library grows organically as clients submit foods, building a Spanish-language nutrition database reusable by all users.

### Curated Local Food DB (`LOCAL_FOODS`)

The first tier of food search is a hardcoded array in `server.js` (~345 entries) with per-100g macros, a typical `serving` in grams, and a companion `FOOD_ALIASES` map for bilingual matching ("burger" → "Hamburguesa sencilla", "malta" → "Malta India"). It covers whole foods, Costco/brand staples, and an extensive Puerto Rican section (mofongo, tostones, arroz con gandules, pernil, tripleta…) plus US fast-food and restaurant plates (hamburguesas, pizza, nuggets, mac and cheese, pancakes, donuts…).

**Why hardcoded instead of Mongo:** instant (no DB round-trip), version-controlled, curated quality (the community `FoodLibrary` is noisy/unmoderated), and it doubles as the grounding source for the AI meal recommender (`resolveIngredientMacros` tries `LOCAL_FOODS` first, then `FoodLibrary`, then USDA). To add foods: append to `LOCAL_FOODS` (per-100g values + serving grams) and add an alias entry keyed by the exact food name.

### "Buscar en internet" (client-side food search)

**User perspective** — In the Buscar tab, a sky-blue "Buscar en internet" button appears under the results (and in the no-results state). It searches external food databases **from the client's own device** and shows results tagged with an "internet" badge; picking one flows into the normal quantity picker.

**Why client-side** — The server's `/api/food-search` already blends internet tiers (Nutritionix → OFF → USDA), but those run on the *server's* connection, keys, and quotas, and generic matches can outrank branded products. The button is an explicit escape hatch that costs the server nothing:

1. **Open Food Facts** (`world.openfoodfacts.org/cgi/search.pl`) — keyless, CORS-enabled, best packaged/Spanish-product coverage. The endpoint intermittently 503s, so failures fall through to…
2. **USDA FoodData Central** — CORS-open; queried with the public `DEMO_KEY`, whose rate limit is **per client IP** — every user brings their own quota, which is the whole point of running it client-side.

Both mappers normalize to the search-result shape (`{name, brand, serving, cal100…, fromInternet: true}`) and escape names with `escNutri` before they're interpolated into `innerHTML` (external data is untrusted). Mobile mirrors the same two-tier logic in `searchInternet()` (no CSP constraints in React Native).

**CSP note** — `connectSrc` now includes `world.openfoodfacts.org` (this also fixed the barcode scanner, whose browser-side OFF fetch had been silently blocked by CSP) and `search.openfoodfacts.org`. The *server's* two OFF call sites were migrated from the dying `/cgi/search.pl` to the modern Search-a-licious API (`search.openfoodfacts.org/search`) via the `searchOffProducts()` helper — note that API is server-only (it doesn't send CORS headers), returns `hits[]`, uses `brands` as an array, and sometimes only carries energy in kJ (converted at 4.184 kJ/kcal).

### Nutrition Label Scanner (AI vision)

**User perspective** — In the add-food modal's "Escanear" tab, below the barcode scanner, the client can photograph a product's Nutrition Facts panel. Claude vision extracts name, serving size, calories, protein, carbs, and fat, and the client lands on a **confirm/edit screen**: every value is an editable input, with a quantity + unit selector (porción / g / oz) that scales the printed per-serving values. Nothing is logged until the client presses confirm — the AI result is a pre-fill, never a silent write.

**Backend — `POST /api/scan-label`** (`server.js`):
- Follows the exact pattern of `/api/parse-food`: `authenticateToken`, feature flag (`FOOD_SCAN_ENABLED` + `foodScanEnabled` on `/api/me`), shared global monthly `AiUsage` cap plus a per-client daily cap (`FOOD_SCAN_DAILY_LIMIT`, default 10, scope `client_scan`).
- Accepts `{ image }` as a data URL or raw base64 (+ optional `mediaType`); validates type (jpeg/png/webp) and size (fits the 2MB `express.json` limit because clients downscale first).
- Calls `claude-haiku-4-5` with an image content block + structured outputs (`output_config.format` with a strict JSON schema: `found`, `name`, `servingText`, `servingGrams`, `calories`, `protein`, `carbs`, `fat`).
- Prompt rules worth knowing: values are extracted **per serving as printed** (never scaled to 100g by the AI); if "Total Fat" is missing, the model **sums all visible fat subtypes including trans**; `servingGrams` comes only from the printed gram weight (0 if absent — never estimated); illegible values return 0 rather than guesses.
- Server sanitizes the response (clamps negatives, 1 decimal, name length cap) before returning.

**Web frontend** (`app.js`, inside `showScanTab`):
- `compressLabelImage()` — canvas downscale to ≤1280px JPEG q0.82 so the base64 upload stays under the body limit.
- `scanLabelPhoto()` — POSTs to `/api/scan-label`, shows a spinner, falls back to the camera view with a toast on `found:false` or errors.
- `showLabelResult()` — the confirm/edit view. Editable name + 4 macro inputs (per-serving base), qty + unit selector. When `servingGrams > 0` it derives per-100g values so the shared footer serving row keeps working; when the label printed no gram weight, only "porción" scaling is offered (g/oz would be a guess).

**Mobile** (`nutricion.tsx`): a 4th "Escanear" tab in the add-food modal, gated on `user.foodScanEnabled`. Uses `expo-image-picker` (camera or gallery) + `expo-image-manipulator` (resize ≤1280px, JPEG base64) → same endpoint → same confirm/edit form (editable name/macros, qty + porción/g/oz chips, live total). Confirm adds to the selected meal slot via the standard partial-save `POST /api/nutrition-logs`, and best-effort teaches the community library like manual entry does.

### Known limitations
- `meals` is stored as a plain object with no type enforcement. A migration or schema change would require custom scripts.
- USDA `DEMO_KEY` will 429 under moderate load.
- No server-side calorie/macro recomputation — the client computes totals locally and sends them. A bug in client-side math would persist silently.
- Food history autocomplete is built from all historical logs on every init — for clients with years of data this could be slow.
- Personal food library edits do NOT re-validate nutrition math — trainer-side could theoretically inject invalid macros.
- Community library is global and unmoderated; any client can submit a food with arbitrary macros.
- Label scanner reads what's printed per serving; blurry or angled photos can misread small decimals (e.g. "0.5g" trans fat). The confirm/edit step is the guard — the client is always shown the values before logging.

---

## 6. Body Metrics & Progress Photos

### User perspective
The trainer logs body measurements (weight, body fat %, BMI, circumferences) for a client. Clients can log their own weight. Progress photos are uploaded by the client and viewable by the trainer. Charts visualize trends over time.

### Database schemas

**`WeightLogSchema`** (model: `WeightLog`)

| Field | Type | Notes |
|---|---|---|
| `clientId` | ObjectId (required) | |
| `date` | String (required) | `YYYY-MM-DD` |
| `weight` | Number (required) | |
| `bodyFat` | Number | nullable |
| `notes` | String | |
| `createdAt` | Date | |

Index: `{ clientId: 1, date: -1 }`.

**`BodyMeasurementSchema`** (model: `BodyMeasurement`)

| Field | Type | Notes |
|---|---|---|
| `clientId` | ObjectId (required) | |
| `date` | String (required) | `YYYY-MM-DD` |
| `weight` | Number | nullable |
| `bodyFat` | Number | nullable |
| `bmi` | Number | nullable; computed by caller, not server |
| `pecho` | String | chest circumference (stored as string to allow fractions like `"27 3/8"`) |
| `biceps` | String | |
| `cintura` | String | waist |
| `cadera` | String | hips |
| `quads` | String | |
| `calves` | String | |
| `notes` | String | |
| `createdAt` | Date | |

Index: `{ clientId: 1, date: 1 }`.

**`ProgressPhotoSchema`** (model: `ProgressPhoto`)

| Field | Type | Notes |
|---|---|---|
| `clientId` | ObjectId (required) | |
| `date` | String (required) | `YYYY-MM-DD` |
| `imageData` | String (required) | base64-encoded image |
| `notes` | String | |
| `category` | String | default `'general'`; freeform |
| `createdAt` | Date | |

Index: `{ clientId: 1, date: -1 }`.

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/weight-logs/:clientId` | any | Last 100 weight logs, `date: -1` |
| `POST` | `/api/weight-logs` | any | Upsert by `{clientId, date}`; fires `weight_update` notification if caller is client |
| `GET` | `/api/body-measurements/:clientId` | any | All measurements sorted `date: 1` |
| `POST` | `/api/body-measurements` | trainer only | Upsert by `{clientId, date}`; 403 if caller is not trainer |
| `DELETE` | `/api/body-measurements/:id` | trainer only | Delete by `_id` |
| `GET` | `/api/progress-photos/:clientId` | any | Last 50 photos, `date: -1` |
| `POST` | `/api/progress-photos` | any | Creates new photo document; fires `progress_photos` notification if caller is client |
| `DELETE` | `/api/progress-photos/:id` | trainer only | Delete by `_id` |

### Frontend flow

**`loadClientMetrics(clientId)`** (`app.js:1654`) — called when the trainer switches to the Metrics tab in a client's profile. Fetches `GET /api/body-measurements/:clientId`, renders an HTML table (most recent first via `[...measurements].reverse()`), and initializes a Chart.js line chart via `renderTrainerChart(key)`.

**`parseMeasurement(v)`** (`app.js:1642`) — handles numeric, decimal, and fraction string formats (e.g. `"27 3/8"`) for circumference fields. Uses regex matching for mixed number (`/^(\d+)\s+(\d+)\/(\d+)$/`) and fraction (`/^(\d+)\/(\d+)$/`) patterns.

**`renderTrainerChart(key)`** (`app.js:1796`) — renders a Chart.js gradient line chart for `weight`, `fat`, `bmi`, or individual circumference fields. Uses `spanGaps: true` to connect over null data points. Chart is destroyed and recreated on tab switch (`trChart.destroy()`). Stats strip (`tr-stat-current`, `tr-stat-change`, `tr-stat-best`) is updated inline.

**`window.showAddMeasurementModal(clientId, totalInches)`** — opens a modal to enter new measurements. BMI is computed client-side as `weight(kg) / (height(m))^2`, converting from imperial if needed.

**`loadClientPhotos(clientId)`** (`app.js:2518`) — fetches progress photos and renders a masonry-style grid. Each photo is displayed as a `<img src="...base64...">` tag.

**Client metrics module** (`client_metricas.html`) — clients can log their own weight via `POST /api/weight-logs`. The client-facing chart uses `WeightLog` data, not `BodyMeasurement` (the latter is trainer-only write).

### Key design decisions
- Circumference measurements are stored as strings to preserve fraction notation (e.g. inches with fractions). `parseMeasurement()` converts to float for chart rendering.
- BMI is computed client-side (the server accepts whatever is sent). This puts math responsibility on the frontend.
- Progress photos are stored as base64 in MongoDB, capped at 50 per fetch. No compression is applied server-side. Images over ~1 MB each will quickly exhaust storage.

### Known limitations
- Base64 photo storage in MongoDB documents is the most significant scalability concern in the entire app. At 50 photos per client and typical mobile photo sizes, a single client could consume tens of MB in the database.
- `BodyMeasurement` write is restricted to trainers only, but read is open to any authenticated user — a client can read all their own measurements directly.
- No duplicate-date protection on `ProgressPhoto` (unlike workouts and nutrition logs which use upsert).

---

## 7. Payments & Invoicing

### User perspective
The trainer creates invoices for clients (amount, period label, due date). Invoices appear in a table with status badges (pending/paid/overdue). The trainer can mark invoices paid, revert them to pending, send a styled HTML invoice email, or delete records. Summary cards show counts by status.

### Database schema — `PaymentSchema` (model: `Payment`)

| Field | Type | Notes |
|---|---|---|
| `clientId` | ObjectId (required) | |
| `trainerId` | ObjectId (required) | scopes all queries to the trainer who created it |
| `amount` | Number (required) | USD |
| `status` | String enum | `'pending'`, `'paid'`, `'overdue'`; default `'pending'` |
| `method` | String | `'ath_movil'`, `'venmo'`, `'paypal'`, `'cash'`, `'other'` |
| `periodLabel` | String | display label e.g. `"Mayo 2026"` |
| `dueDate` | String (required) | `YYYY-MM-DD` |
| `paidDate` | String | `YYYY-MM-DD`; auto-set on mark-paid if not supplied |
| `notes` | String | |
| `createdAt` | Date | |

Index: `{ trainerId: 1, dueDate: -1 }`.

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/payments` | trainer | All payments for `trainerId: req.user.id`; populates `clientName` in memory |
| `GET` | `/api/payments/client/:clientId` | trainer | Payments for one client filtered by `trainerId` |
| `POST` | `/api/payments` | trainer | Creates new payment; requires `clientId`, `amount`, `dueDate` |
| `PATCH` | `/api/payments/:id` | trainer | Updates allowed fields; auto-sets `paidDate` when `status` becomes `'paid'`; clears `paidDate` when status reverts |
| `DELETE` | `/api/payments/:id` | trainer | Deletes; scoped to `{ _id, trainerId }` so trainer can't delete others' records |
| `POST` | `/api/payments/:id/invoice` | trainer | Sends HTML invoice email to client; builds deep links for Venmo and PayPal from `trainer.paymentHandles` |

Client name population in `GET /api/payments` is done in-memory: fetches all unique `clientId`s, queries `User` for names, builds a map, and merges before returning. This is not a MongoDB `$lookup` — it's two sequential queries.

### Frontend flow

**`renderPaymentsView()`** (`app.js:4601`) — entry point for the Pagos module. Fetches `GET /api/payments`, stores in module-level `paymentsDb`, calls `renderPaymentsTable()`. Wires search input, status filter select, and the "Nueva Factura" button (once, using a `dataset.wired` guard to prevent double-binding on re-render).

**`renderPaymentsTable()`** (`app.js:4531`) — pure render function; reads `paymentsDb`, applies client-side overdue elevation (if `status === 'pending'` and `dueDate < today`, display as overdue without changing the DB), filters by search text and status dropdown, updates summary cards (`count-paid`, `count-pending`, `count-overdue`), and renders the table body.

**Overdue elevation** is intentionally client-side only — the DB `status` remains `'pending'` until the trainer explicitly marks it overdue. This prevents the server from needing a cron job.

**`openNewInvoiceModal()`** (`app.js:4644`) — populates the client `<select>` from `mockClientsDb`, defaults `dueDate` to end of current month, defaults `periodLabel` to current month name + year.

**`handleCreateInvoice()`** (`app.js:4669`) — validates inputs, POSTs to `/api/payments`, on success refreshes `paymentsDb` and re-renders the table.

**`window.markPaymentPaid(id)`** / **`window.markPaymentPending(id)`** — call `PATCH /api/payments/:id` with `{ status: 'paid' }` or `{ status: 'pending' }`, then refresh.

**`window.sendPaymentInvoice(id, clientName)`** — calls `POST /api/payments/:id/invoice`, shows success/error toast.

**Payment handles** (trainer settings) — `paymentHandles.athMovil`, `.venmo`, `.paypal` are set in Settings (`initSettings()` in `app.js`) via `PUT /api/me`. Invoice emails pull these handles server-side when generating deep links. Venmo link format: `https://venmo.com/{handle}?txn=pay&amount={amount}&note={period}`. PayPal: `https://paypal.me/{handle}/{amount}`.

### Key design decisions
- `trainerId` is always set from `req.user.id` (JWT), not from the request body, preventing a trainer from claiming payments belonging to another trainer.
- `paidDate` auto-set on the server means the trainer doesn't have to manually enter it.
- Overdue status is display-only on the client — no nightly job needed.

### Known limitations
- No currency support other than USD — `amount` is a plain Number with no currency field.
- No partial payment or payment history — each `Payment` document represents a single invoice, not a running balance.
- Client name population uses two sequential queries rather than a `$lookup` aggregation, which scales poorly with large client lists.
- No email templating engine — invoice HTML is hardcoded in the route handler.

---

## 8. Notifications

### User perspective
Trainer receives a feed of activity events from clients (workout completions, missed workouts, RPE submissions, weight logs, nutrition logs, progress photo uploads, new client created, program assigned). Unread count is shown as a badge on the sidebar bell icon, polled every 60 seconds.

### Database schema — `NotificationSchema` (model: `Notification`)

| Field | Type | Notes |
|---|---|---|
| `trainerId` | ObjectId (required) | always the single trainer account |
| `clientId` | ObjectId (required) | |
| `clientName` | String (required) | denormalized for display |
| `type` | String enum (required) | `workout_completed`, `workout_missed`, `metric_resistance`, `nutrition_logged`, `progress_photos`, `weight_update`, `workout_comment`, `video_upload`, `reported_issue`, `metric_inactivity`, `program_assigned`, `client_created`, `rpe_submitted` |
| `title` | String (required) | verb phrase, e.g. `"completó su entrenamiento"` |
| `message` | String | detail line |
| `data` | Mixed | arbitrary extra payload |
| `isRead` | Boolean | default `false` |
| `createdAt` | Date | |

Index: `{ trainerId: 1, isRead: 1, createdAt: -1 }`.

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/notifications/unread-count` | any | `countDocuments({ trainerId: req.user.id, isRead: false })` |
| `GET` | `/api/notifications` | any | Last 50 notifications for trainer, `createdAt: -1` |
| `PUT` | `/api/notifications/:id/read` | any | Sets `isRead: true` on one notification |
| `PUT` | `/api/notifications/read-all` | any | `updateMany` all unread for trainer |

**Route ordering note:** `GET /api/notifications/unread-count` must be registered before `GET /api/notifications/:id/...` in the route list to prevent Express from matching `"unread-count"` as an `:id` parameter. This is explicitly noted in the source (`// MUST be before :id route`).

**`createNotification()`** (`server.js:343`) — internal async helper called by route handlers when client actions occur. Finds the trainer by `role: 'trainer'` (assumes a single trainer), creates the `Notification` document. Errors are caught and logged but do not fail the parent request.

### Frontend flow

**`fetchNotificationCount()`** (`app.js:208`) — called immediately after trainer login and then every 60 seconds via `notificationPollInterval = setInterval(fetchNotificationCount, 60000)`. Updates `#notification-badge` text and toggles `hidden`.

**`fetchAndRenderNotifications(filter)`** (`app.js:226`) — fetches all notifications, applies one of three filters: `'7days'` (default), `'unread'`, or `'all'`. Filter is applied client-side on the already-fetched array.

**`renderNotificationItem(n)`** (`app.js:260`) — renders a single notification card with left-border color from `getNotificationConfig(n.type)`, relative timestamp from `getTimeAgo(date)`, and a click handler that calls `window.markNotificationRead(id)` if unread. Client name is a clickable span that calls `window.openClientProfile(n.clientId)`.

**`getNotificationConfig(type)`** (`app.js:286`) — maps each notification type to a Font Awesome icon class and hex color. Falls back to `{ icon: 'fas fa-bell', color: '#FFDB89' }`.

**`window.markNotificationRead(id)`** / **`window.markAllNotificationsRead()`** (`app.js:318`) — call the respective API routes then refresh count and feed.

### Key design decisions
- `clientName` is denormalized into the notification document so the feed can render without joining to the `User` collection.
- The trainer is identified by `role: 'trainer'` lookup rather than a hardcoded ID, making the system portable if the trainer account is recreated.
- Polling (60s interval) is used instead of WebSockets for simplicity.

### Known limitations
- Single-trainer assumption is baked in — `createNotification` does `User.findOne({ role: 'trainer' })` and uses the first result. A multi-trainer setup would require a `trainerId` parameter to every client action.
- No push notifications — the trainer must have the app open to see badge updates.
- Notifications are never pruned. Over time the collection will grow unboundedly.
- The 50-notification fetch limit means old notifications become invisible even if not read.

---

## 9. Settings & User Preferences

### User perspective
Users can update their display name, last name, profile picture, and unit system (imperial/metric). The trainer can additionally configure ATH Móvil, Venmo, and PayPal payment handles. Health data (THR, Max HR) is displayed as read-only (set by trainer). A dark/light theme toggle persists to `localStorage`.

### Database fields (within `UserSchema`)
`name`, `lastName`, `unitSystem` (`'imperial'`|`'metric'`), `servingUnit` (`'g'`|`'oz'`), `profilePicture` (base64 string), `paymentHandles.athMovil`, `paymentHandles.venmo`, `paymentHandles.paypal`, `thr`, `mahr`.

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/me` | any | Full user profile minus password fields |
| `PUT` | `/api/me` | any | Updates `name`, `lastName`, `unitSystem`, `profilePicture`, `servingUnit`; optionally `macroSettings.goal{Protein,Carbs,Fat}` via `macroGoals`; optionally `paymentHandles` if caller is trainer |

Allowlist pattern: only fields in `allowedFields = ['name', 'lastName', 'unitSystem', 'timezone', 'profilePicture', 'servingUnit']` are accepted from the request body. `paymentHandles` is handled as a separate block restricted to `req.user.role === 'trainer'`.

### Frontend flow

**`initSettings()`** (`app.js:338`) — async; fetches `GET /api/me`, populates all form fields. If trainer, un-hides `#payment-handles-section` and wires `#save-payment-handles-btn`.

**Profile picture flow:**
1. `#change-photo-btn` triggers `#profile-pic-input` file picker.
2. File is validated (max 5 MB, JPEG/PNG/GIF only).
3. `FileReader.readAsDataURL()` opens the photo editor modal.
4. **`openPhotoEditor(src)`** (`app.js:430`) — shows a 192×192px crop circle with drag-to-reposition and a zoom slider. `editorState` tracks `{ x, y, scale, baseScale, dragging, lastX, lastY }`. `baseScale` is computed on `img.onload` as `Math.max(CIRCLE_PX / naturalWidth, CIRCLE_PX / naturalHeight)` to ensure cover fit.
5. **`exportCroppedPhoto()`** (`app.js:449`) — renders the positioned/scaled image to a 400×400 canvas and returns `canvas.toDataURL('image/jpeg', 0.92)`.
6. The exported base64 string is stored in `window._pendingProfilePicture`.
7. On `#save-settings-btn` click, if `window._pendingProfilePicture` exists, it is included in the `PUT /api/me` body.

**Unit toggle** — uses a CSS translate trick: `#unit-toggle-circle` toggles `translate-x-0` / `translate-x-5` to simulate a toggle switch. Actual value is read from `unitCircle.classList.contains('translate-x-5')`.

**`loadSession()`** (`app.js:691`) — `() => JSON.parse(localStorage.getItem('auth_user'))`. Used throughout the app to get the cached user without an API call.

**Theme toggle** — `document.documentElement.classList.toggle('dark')` + `localStorage.setItem('theme', ...)`. `applyThemePreferenceEarly()` reads this on page load, before content renders, to avoid flash.

**After save** — `PUT /api/me` response is merged back into `localStorage.auth_user` to keep the in-memory session in sync.

### Key design decisions
- Profile pictures are stored as base64 in MongoDB because no external storage service is configured. The `PUT /api/me` body limit is 2 MB (`express.json({ limit: '2mb' })`). A 400×400 JPEG at quality 0.92 is typically 30–60 KB, well within this limit.
- `paymentHandles` venmo value has `@` stripped server-side (`ph.venmo.replace('@', '').trim()`) so deep links are always formatted correctly.

### Known limitations
- Email address is read-only in Settings UI — there is no route to change it.
- `timezone` is in the `allowedFields` list on the server but has no corresponding UI control in `ajustes_content.html`. It can only be set when creating a client.
- Theme preference is stored in `localStorage` only, not the database — it doesn't sync across devices.

---

## 10. Groups

### User perspective
The trainer creates named groups (e.g. "Mujeres", "Presencial") and assigns clients to them. Groups appear as filters on the clients list. The default group "General" is seeded on startup and cannot be deleted via UI.

### Database schema — `GroupSchema` (model: `Group`)

| Field | Type | Notes |
|---|---|---|
| `name` | String (required, unique) | |
| `createdBy` | ObjectId (ref: User) | trainer's user ID |
| `createdAt` | Date | |

No additional indexes beyond the unique `name` constraint.

### Backend routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/groups` | any | All groups sorted `name: 1` |
| `POST` | `/api/groups` | trainer | Creates group; checks for existing name before insert |
| `DELETE` | `/api/groups/:id` | trainer | Deletes by `_id`; does not cascade-update clients in that group |

### Frontend flow

**`fetchGroupsFromDB()`** (`app.js:155`) — fetches all groups, maps to `mockGroupsDb` (array of name strings). Ensures `'General'` is always first.

**`renderGroupOptions()`** (`app.js:1399`) — populates group `<select>` elements in the "Add Client" form from `mockGroupsDb`.

The groups management UI is embedded in the Clientes section — adding and deleting groups directly updates `mockGroupsDb` and re-renders group selects after the API call.

### Key design decisions
- Groups are stored as a name string on the `User.group` field, not as a foreign key ObjectId. This means deleting a group does not automatically update clients that belong to it.
- `mockGroupsDb` stores only names (not the full Group documents) because only the name is needed for filtering and dropdowns.

### Known limitations
- No cascade delete: deleting a group leaves clients with a `group` value pointing to a now-deleted group name.
- No group membership count displayed in the groups list.
- The "General" group is seeded but not protected from deletion via the API — the UI just doesn't expose a delete button for it.

---

## 11. Toast & Confirm UI System

### User perspective
Non-blocking toast notifications replace `alert()`. Confirm dialogs replace `confirm()` with a styled modal that returns a Promise.

### Implementation

Both systems are initialized inline in `app.js` before any module loads, and exposed on `window` so they can be called from any dynamically-loaded HTML fragment.

**`window.showToast(message, type, duration)`** (`app.js:55`):
- Creates a `#toast-container` div fixed to `bottom:24px; right:24px; z-index:9999` on first call (IIFE at `app.js:48`).
- `type` options: `'success'` (green), `'error'` (red), `'info'` (gold). Defaults to `'info'`.
- `duration` defaults to 3500ms.
- Each toast is a dynamically created `div` with slide-in animation (`opacity: 0 → 1`, `translateX(20px) → 0`) via `requestAnimationFrame`.
- Auto-removes after `duration`ms with a 300ms fade-out.
- Has an `×` close button that removes the toast immediately.
- Multiple toasts stack vertically (flexbox column).

**`window.showConfirm(message, options)`** (`app.js:79`):
- Returns a `Promise<boolean>`.
- Options: `{ confirmLabel: 'Confirmar', cancelLabel: 'Cancelar', danger: true }`.
- Renders a full-screen `backdrop-blur-sm` overlay with a centered card.
- `danger: true` colors the confirm button red; `danger: false` colors it gold.
- Resolves `true` on confirm, `false` on cancel or backdrop click.
- Usage: `const yes = await showConfirm('¿Eliminar?', { confirmLabel: 'Eliminar', danger: true });`

### Key design decisions
- Toast container is created once with an IIFE and referenced by ID on subsequent calls, avoiding duplicate containers.
- `showConfirm` uses a Promise-based API identical to the native `confirm()` pattern, making it a drop-in replacement with `await`.
- Both functions are attached to `window` because they need to be called from HTML `onclick` attributes in dynamically-loaded module fragments (where the `app.js` closure scope is not accessible).

### Known limitations
- `showToast` HTML uses `innerHTML` with the `message` parameter — if `message` contains user-controlled content it could be an XSS vector. Currently all callers use static strings or server-controlled data.
- No toast queue limit — rapidly firing many errors could stack dozens of toasts.

---

## 12. SPA Architecture (loadModule, apiFetch, role routing)

### Overview

FitBySuarez is a Single Page Application hosted from a single `index.html`. The Express server has a catch-all `GET *` route that serves `public/index.html`. All navigation happens client-side by fetching HTML fragment files and injecting them into `#main-content`.

### Shell structure

`public/index.html` — root HTML. Contains `#auth-screen` and `#dashboard-container`. `dashboard-container` has `#sidebar-placeholder` (where the role-appropriate sidebar HTML is injected) and `#main-content` (where module content is injected).

`public/trainer-dashboard.html` — sidebar HTML for the trainer role. Contains nav links, collapse button, notification badge, logout button, trainer name + avatar.

`public/client-dashboard.html` — sidebar HTML for the client role.

### Key functions

**`loadModule(name)`** (`app.js:877`):
```js
const loadModule = async (name) => {
    if (MODULE_CACHE[name]) return MODULE_CACHE[name];
    const res = await fetch(`${name}.html`);
    const html = await res.text();
    MODULE_CACHE[name] = html;
    return html;
};
```
`MODULE_CACHE` is a plain object keyed by module name. Once a module is fetched it is never re-fetched (no cache invalidation). Module names map directly to file names: `'trainer_home'` → `public/trainer_home.html`.

**`router(user)`** (`app.js:888`):
- If no `user` object, loads `localStorage.auth_user` via `loadSession()`.
- If still no user: shows `#auth-screen`, hides dashboard.
- If user: hides auth screen, shows dashboard.
- Loads the role-appropriate sidebar HTML via `loadModule(dashModule)` and injects into `#sidebar-placeholder`.
- For trainers: loads `trainer_home.html`, calls `renderTrainerHome()`, starts notification polling.
- For clients: loads `client_inicio.html`, calls `initClientHome()`.
- Triggers first-login modal if `user.isFirstLogin`.

**`updateContent(title, contentHtml)`** (`app.js:849`):
- Injects content into `#main-content`.
- Detects calendar view by checking for `'client-calendar-grid'` in the HTML string — if true, removes padding and rounds from the container for edge-to-edge layout.
- Wraps content in a glassmorphism card: `bg-[#030303]/85 backdrop-blur-2xl border border-white/[0.06]`.

**`apiFetch(url, options)`** (`app.js:19`):
- Wrapper around native `fetch`.
- Auto-attaches `Authorization: Bearer <token>` from `localStorage.auth_token`.
- On `401` with a token present: clears `auth_token` and `auth_user` from localStorage and calls `location.reload()` to force re-login.
- On `401` without a token: throws `'Session expired'` without reloading (prevents infinite reload on login page).

> **Gotcha — file uploads.** `apiFetch` sets `Content-Type: application/json` by
> default, which is **wrong for a `FormData` body**. The browser must write that
> header itself so it can append the multipart `boundary=...`; overriding it
> produces a boundary-less multipart payload, `express.json()` then tries to
> parse it, and the request dies with
> `Unexpected token '-', "------WebK"... is not valid JSON`.
>
> `apiFetch` now detects `options.body instanceof FormData` and omits the header
> in that case. This is why the older uploaders — profile picture
> (`/api/me/profile-picture`) and progress photos (`/api/progress-photos`) — call
> **raw `fetch()`** instead: they were sidestepping this bug. They still work and
> were left alone, but new upload code should use `apiFetch` and gets the 401
> handling for free. The mobile client's `lib/api.ts` has always had this check.

### Navigation model

Sidebar nav links in `trainer-dashboard.html` have `href` values pointing to fragment HTML files (e.g. `href="/clientes_content.html"`). The app intercepts these clicks (wired in the sidebar init logic) and instead calls `loadModule('clientes_content')` + `updateContent(...)`. Direct URL navigation to `href` paths would also work (Express serves index.html for all routes), but the fragment files themselves are not complete HTML pages — they are content-only divs.

Some nav items use `href="#"` and are wired entirely via JavaScript click handlers (e.g., Pagos, Ajustes, Inicio).

### Module list and their init functions

| File | Role | Init function |
|---|---|---|
| `trainer_home.html` | trainer | `renderTrainerHome(trainerName, filterType)` |
| `clientes_content.html` | trainer | `window.renderClientsTable()` |
| `programas_content.html` | trainer | wired inline |
| `library_content.html` | trainer | wired inline |
| `pagos_content.html` | trainer | `renderPaymentsView()` |
| `notifications_content.html` | trainer | `fetchAndRenderNotifications(filter)` |
| `ajustes_content.html` | both | `initSettings()` |
| `client_inicio.html` | client | `initClientHome()` |
| `client_nutricion.html` | client | `initClientNutrition()` |
| `client_metricas.html` | client | wired inline |
| `client_programas.html` | client | wired inline |
| `client_progress.html` | client | wired inline |
| `client_equipo.html` | client | wired inline |

### Recipe: Adding a New Page/Module

Concrete steps to add a page — say, a new client-facing "Recetas" (Recipes) module. This is the pattern every existing module follows.

**1. Create the HTML fragment.** New file `public/client_recetas.html` — a content-only div, no `<html>`/`<head>`/`<body>`. It gets injected into `#main-content`, so it should start with a wrapper div and can use any Tailwind utility classes already loaded via CDN:
```html
<div id="recetas-module">
  <h2 class="text-2xl font-bold text-[#FFDB89]">Recetas</h2>
  <div id="recetas-list"></div>
</div>
```

**2. Add a backend route (if the page needs data).** In `server.js`, define the schema (if new data) and route, following the existing pattern: `authenticateToken` on every route, `assertOwnership(req, res, clientId)` on any client-scoped read/write, and role restriction (`authorizeRoles('trainer','admin')`) if the page is trainer-only. Example:
```js
app.get('/api/recipes/:clientId', authenticateToken, async (req, res) => {
    if (!assertOwnership(req, res, req.params.clientId)) return;
    const recipes = await Recipe.find({ clientId: req.params.clientId });
    res.json(recipes);
});
```

**3. Write the init function in `app.js`.** Every module has a function that runs after its HTML is injected — this is where you `apiFetch` data and wire event listeners (the HTML fragment has no `<script>` tag; all JS lives in `app.js`):
```js
const initClientRecetas = async () => {
    const session = loadSession();
    if (!session) return;
    const res = await apiFetch(`/api/recipes/${session.id}`);
    const recipes = res.ok ? await res.json() : [];
    document.getElementById('recetas-list').innerHTML = recipes.map(r =>
        `<div>${escHtml(r.name)}</div>`
    ).join('');
};
```
Always escape client-controlled strings with `escHtml` before interpolating into `innerHTML` (see Section 13 — this is the platform's stored-XSS defense).

**4. Register the module in the loader.** Find the `if/else if` chain around `app.js:1593` (where `initClientNutrition()` etc. are dispatched after `loadModule`) and add a branch:
```js
if (moduleToLoad === 'client_recetas') initClientRecetas();
```

**5. Wire the nav link.** Add a sidebar link in `client-dashboard.html` (or `trainer-dashboard.html` for trainer-only pages) pointing at the module name, following the existing `href="#"` + click-handler pattern used by other client-side-routed links (see "Navigation model" above), or add a branch in the link-text matching logic near `app.js:9172`.

**6. Role-gate it if needed.** There is no route table — a page is only reachable if a nav link exists in the sidebar the user's role loads (`trainer-dashboard.html` vs `client-dashboard.html`, chosen in `router()`). If a client-only page must also be *server*-safe against a trainer poking the API directly, add `assertOwnership` (trainers pass through) or `authorizeRoles` as needed — **never rely on the missing nav link alone as a security boundary.**

**7. Reuse existing UI primitives** instead of rebuilding them: `showToast()` / `showConfirm()` (Section 11) for feedback, `escHtml()` for safety, `apiFetch()` for all network calls (handles the auth header and 401 redirect for you).

### Global state variables

Key module-level state in `app.js` (accessible to all closures within `DOMContentLoaded`):
- `mockClientsDb: []` — cached clients array
- `mockProgramsDb: []` — cached programs array
- `globalExerciseLibrary: []` — cached exercise library
- `mockGroupsDb: []` — cached group names
- `MODULE_CACHE: {}` — HTML fragment cache
- `currentClientViewId` — ID of client currently being viewed
- `currentNotifFilter` — `'7days'` | `'unread'` | `'all'`
- All editor state variables prefixed with `editor` (see section 3)

### Key design decisions
- HTML fragment caching (`MODULE_CACHE`) avoids re-fetching modules on every navigation, but means module HTML changes require a page reload to take effect.
- `apiFetch` centralizes all auth token handling — no module needs to think about JWT.
- Role routing is binary (trainer vs. client) and handled entirely in `router()`. There is no client-side route table or URL-based routing.
- `injectGlobalStyles()` (`app.js:726`) injects a `<style id="dynamic-styles">` tag once with calendar, editor, superset connector, and responsive CSS that cannot be expressed with Tailwind utility classes alone.

### Known limitations
- Deep linking is not supported (pasting `#/programa/<id>` into a fresh tab restores the last module, not that exact view) — but browser **Back/Forward now work**, see below.

### Browser history (Back / Forward)

Every view used to render at `/`, so the browser's Back button left the site entirely. The app now records one history entry per in-app navigation:

- **State shapes:** `{view:'module', module}`, `{view:'client', clientId}`, `{view:'program', programId}`.
- **Push points:** `loadAndInitModule()` (sidebar modules), `openClientProfile()`, `openProgramBuilder()`, and the builder's "Volver a programas". `pushAppState()` de-duplicates identical consecutive states, and the *first* view uses `replaceState` so entry 0 is a real view (Back from it correctly exits the site).
- **Restore:** a `popstate` listener calls `restoreAppState(event.state)`, which re-renders the view. A `suppressHistoryPush` flag prevents the restore from pushing new entries (a program restore internally loads the programs module first).

> ⚠️ **Why the URLs are hashes (`#/clientes`), not paths (`/clientes`).** Module loading uses a **relative** fetch — ``fetch(`${moduleToLoad}.html`)``. With a real path like `/programa/abc`, that relative URL resolves against `/programa/` and 404s. Hash URLs keep `location.pathname` at `/`, so every relative fetch in the app keeps resolving correctly. This is the kind of constraint that only shows up at runtime — worth remembering whenever you add routing to an app that fetches relative assets.
- `MODULE_CACHE` has no TTL or size limit. In a long session, all visited modules remain in memory.
- All global state is in a single closure — there is no state management library. Complex inter-module state is shared via `window.*` properties and module-level variables, making the dependency graph implicit.
- `updateContent()` destroys and re-creates module HTML on every navigation, losing any unsaved form state in the replaced module.

---

## 13. Security Posture

The platform is multi-tenant in spirit (one trainer, many clients), so the core risks are **IDOR** (one client reaching another's data) and **privilege escalation**. Both are addressed by design.

### Authentication & secrets
- JWT in an **HttpOnly, Secure, SameSite** cookie (`auth_token`, 7-day expiry). The token is never exposed to JS; `apiFetch` relies on the browser/native layer to send it.
- **`JWT_SECRET` boot guard** (`server.js`): the app **refuses to start in production** if `JWT_SECRET` is unset, equal to the placeholder, or shorter than 32 chars — a missing secret would let anyone forge admin tokens. Non-production logs a loud warning instead.
- Login is **rate-limited** (`authLimiter`, 10 / 15 min) and bcrypt-hashes passwords. Inputs are explicitly type-checked (`typeof email === 'string'`) to defeat NoSQL-operator injection (e.g. `{ "$gt": "" }`).
- Password recovery and invite activation use **hashed, single-use, time-boxed tokens** (reset = 1 h, invite = 7 days); the raw token only ever travels in the email link.

### Authorization
- **`assertOwnership(req, res, clientId)`** guards every client-data endpoint (workouts, nutrition, weights, measurements, photos, exercise history): a `client` may only act on their own `id`; trainers/admins pass. Trainer-only routes use `authorizeRoles('trainer','admin')`, and payment reads are additionally scoped to `trainerId`.
- **Mass-assignment is blocked by allowlists.** `PUT /api/me` and `PUT /api/clients/:id` each copy only an explicit set of fields — `role`, `password`, `email`, and invite/reset tokens are **not** updatable, so no client can self-escalate to trainer.
- Self-signup (`provisionSignupAccount`) never overwrites an existing account — an existing email reuses the account and only attaches a payment (no takeover, no data clobber).

### Output safety (XSS)
- The SPA renders with `innerHTML`, so all **client-controlled strings** (names, food names, exercise results/history, nutrition & photo notes, notification text) are escaped with `escHtml` before interpolation. This matters because client-entered text is rendered in the **trainer's** browser — an unescaped field would be a stored-XSS vector from client → trainer.

### Webhooks & dependencies
- Stripe (`constructEvent`) and PayPal (`verify-webhook-signature` against `PAYPAL_WEBHOOK_ID`) webhooks are **signature-verified**; PayPal returns `503` if its webhook id is unset rather than trusting the event.
- Dependencies are kept clean (`npm audit` → 0 vulnerabilities).

### Data persistence guarantees
Client entries and uploads are **durable** — there is no mechanism that erases them randomly:
- Storage is MongoDB Atlas + Cloudinary (both cloud, permanent). Image uploads are `type: 'upload'` (no expiry); profile pics use a deterministic `public_id` with `overwrite` (always one current copy).
- **No TTL** on any client-data collection (only `PendingSignup`, an ephemeral 24 h signup-redirect record). **No cron / scheduled cleanup.** All deletes are explicit/user-initiated.
- The one automated deletion — program → calendar **re-sync** — only removes *future, untouched, program-derived* days; `isProtectedWorkout` blocks deletion of anything completed, missed, RPE'd, with logged results, or manually edited (see section 3).
- Nutrition saves are **partial** (`$set` of only provided fields), so saving water never wipes meals, and logging exercise never wipes either.

---

## 14. Public Landing Page & Bilingual Content

Everything before login lives in `public/index.html` inside `#auth-screen`. It is **not** part of the
SPA module system — it is static markup that ships with the page, so it renders instantly and is
visible to search engines. `#dashboard-container` (the SPA) is the sibling that takes over after auth.

### 14.1 Section order, and why it's ordered that way

A landing page is an argument, and each section answers the objection the previous one raises:

| Order | Section | Anchor | The job it does |
|---|---|---|---|
| 1 | Hero + login card | — | Says what this is, and lets existing clients in without scrolling |
| 2 | Daily tip bar | — | Movement / life; proves the platform is active |
| 3 | **¿Por qué unirte?** | `#por-que-unirte` | Answers *"what do I actually get?"* |
| 4 | Funcionalidades | — | Proves the previous claim with concrete tooling |
| 5 | **Planes** | `#planes` | Answers *"what does it cost?"* — placed **after** value, never before |
| 6 | **Sobre mí** | `#sobre-mi` | Answers *"who is this person?"* |
| 7 | **¿Qué me diferencia?** | `#que-me-diferencia` | Answers *"why not a cheaper app?"* |
| 8 | Testimonios | `#testimonios` | Third-party proof of everything above |
| 9 | CTA de cierre | — | Catches the reader who scrolled the whole way |
| 10 | Blog | `#blog-section` | Free value / SEO surface |
| 11 | Contacto | `#contact-section` | The low-commitment alternative to paying |
| 12 | Footer | — | Logo, social, legal, copyright |

**Multiple CTAs, deliberately staged.** A visitor converts at different moments, so there are five
entry points: the nav "Empezar" button, the CTA under *¿Por qué unirte?*, the two plan buttons, the
"Hablemos de tus metas" button under *Sobre mí*, and the closing CTA. Buying CTAs go to
`/signup.html`; hesitant-visitor CTAs scroll to `#contact-section`.

### 14.2 Pricing has exactly one source of truth

The plan cards are **hand-written HTML**, but the prices they show ($95/mes, $260) mirror
`SIGNUP_PLANS` in `server.js`. That array is what `/api/signup/plans` serves and what Stripe
actually charges.

> ⚠️ **If you change a price, change it in `SIGNUP_PLANS` first**, then update the two figures in the
> `#planes` section. The landing page is marketing copy; the server is the authority. They are not
> wired together, so they can drift — and a landing page advertising a price the checkout doesn't
> honor is the worst kind of bug.

Each plan button links with a query param that preselects that plan at checkout:

```html
<a href="/signup.html?plan=monthly">        <!-- id de SIGNUP_PLANS -->
<a href="/signup.html?plan=progressions3">
```

`signup.html` reads it defensively — `findIndex` on the plan id, falling back to index `0` when the
param is missing or unknown, so a stale or hand-edited link can never render a checkout with **no**
plan selected.

### 14.3 The i18n system (`data-key`)

Spanish is the default; English is a toggle. There is no i18n library — the whole mechanism is ~40
lines and worth understanding because **every new section must participate in it or it will simply
stay Spanish when a visitor switches to English.**

**How it works.** A `translations` object holds two parallel dictionaries (`es` and `en`). Any element
carrying `data-key="someKey"` gets its text replaced from the active dictionary; `data-key-ph` does
the same for `placeholder` attributes.

```html
<h2 data-key="whyTitle">¿Por qué unirte a mi programa?</h2>
```

```js
translations.es.whyTitle = "¿Por qué unirte a mi programa?";
translations.en.whyTitle = "Why join my program?";
```

**The subtlety worth knowing.** `applyLanguage()` does not blindly set `textContent` — that would
delete child elements. When an element is an `<a>`/`<button>` or contains an `<i>`, `<span>`,
`<strong>`, `<em>` or `<b>`, it walks `childNodes` and rewrites only the **text nodes**, leaving the
Font Awesome `<i>` icon intact. This is why a button can be written as:

```html
<a ... data-key="whyCta"><i class="fas fa-bolt"></i> Empezar ahora</a>
```

…and still keep its icon after switching languages. If you nest text inside a `<span>` for styling,
put the `data-key` on the **span**, not the ancestor — otherwise the ancestor's text-node walk will
skip it. (`plan1Period` is exactly this case: the `/mes` suffix is a styled span inside the price
`<p>`, so it carries its own key.)

**Checking your work.** Both dictionaries must stay at equal length with identical key sets. A key
present in `es` but missing from `en` silently leaves the Spanish string on screen. This one-liner
audits parity and catches duplicate keys (which JS object literals silently overwrite):

```bash
node -e "const s=require('fs').readFileSync('public/index.html','utf8');const b=s.slice(s.indexOf('const translations = {'));const es=b.slice(b.indexOf('es: {'),b.indexOf('en: {')),en=b.slice(b.indexOf('en: {'));const k=x=>[...x.matchAll(/^\s{6}([A-Za-z]\w*):/gm)].map(m=>m[1]);const E=k(es),N=k(en);console.log('es',E.length,'en',N.length,'| solo ES:',E.filter(x=>!N.includes(x)),'| solo EN:',N.filter(x=>!E.includes(x)))"
```

### 14.4 Two language keys, and why there are two

| Key | Storage | Meaning |
|---|---|---|
| `fbs_lang` | `localStorage` | The **saved default**. Only written when the visitor accepts the "¿Hacer X tu idioma predeterminado?" prompt. |
| `fbs_lang_session` | `sessionStorage` | The language being viewed **right now**, saved or not. |

This split exists because of a real bug: a visitor toggling to English *without* saving a default,
then clicking "Terms & Conditions", used to land on a Spanish page — because the legal page only read
`localStorage`, which was still `null`. Both the landing page and the legal pages now resolve
language as:

```js
sessionStorage.getItem('fbs_lang_session') || localStorage.getItem('fbs_lang') || 'es'
```

…so the language follows the visitor across pages within a tab, while "default language" keeps its
original, deliberate meaning. Both reads/writes are wrapped in `try/catch` because Safari private
mode throws on storage access.

### 14.5 Legal pages (`terminos.html`, `privacidad.html`)

Standalone pages served straight off `express.static('public')` — not SPA modules, so they are
linkable, shareable and crawlable.

**They use a different translation strategy on purpose.** The landing page swaps ~150 short strings,
so per-string `data-key` is right. Legal pages are long prose, where 60 keys of paragraph-length text
would be miserable to maintain and easy to desynchronize. Instead each page holds two complete
content blocks — `#content-es` and `#content-en` — and the toggle just flips `.hidden` between them.
Only the page *chrome* (nav "Volver", footer links, `document.title`) uses a small key map.

> **The trade-off, stated honestly:** whole-block swapping means both language versions ship in every
> page load, and a change to a clause must be made in **two** places. That's accepted because legal
> text changes rarely and must stay coherent per language — a half-translated contract is worse than
> a slightly larger page.

Both pages are **starter drafts, not lawyer-reviewed.** They cover the Stripe billing terms, the
cancellation/refund rules, the health disclaimer (the clause that matters most for a training
business), and — in the privacy policy — the actual subprocessors this app uses: Stripe, MongoDB
Atlas, Cloudinary and Anthropic (the nutrition-label scanner). If a subprocessor is ever added or
removed, **that table in `privacidad.html` is the thing to update.**

### 14.6 The build step you must not forget

`index.html` loads **`/output.css`**, a prebuilt Tailwind file — **not** the Tailwind CDN.

> ⚠️ Any utility class you add to the landing page **does not exist** until you rebuild:
>
> ```bash
> npm run build:css
> ```
>
> This is a cousin of the CDN-JIT trap in section 3. The failure mode is identical and just as quiet:
> the markup looks correct, no error appears in the console, and the element simply renders unstyled
> or with a collapsed layout. **Rebuild, then look at the page in a browser** — a type-check cannot
> catch this class of bug.

### 14.7 Collapsible Login Card (polished UX)

The login card on the hero section is now **collapsible by default**, reducing visual clutter while keeping login accessible:

**UI behavior:**
- **Closed state** (default on page load): Shows only the header "Accede a tu perfil" with a chevron icon (`▼`) and a golden "Iniciar sesión" button. Clicking either toggles open.
- **Open state**: Full login form reveals with email, password, "Recordarme", forgot-password link, and submit button. The golden button hides. Chevron rotates 180°.
- **Focus management**: Email field auto-focuses when card opens.
- **Integrations**: Forgot password, password reset, and setup-account flows all work seamlessly with the collapsible mechanism.

**Code:**
- `toggleLoginCard(forceOpen)` function in `index.html` (line ~1750) handles all toggle logic.
- `#login-header-toggle` clicks the header to toggle; `#login-open-btn` (the golden button) opens with `toggleLoginCard(true)`.
- `#login-collapse` wraps the form and is toggled `.hidden`.
- Chevron (`#login-chevron`) CSS-transforms: `180deg` on open, `0deg` on close.

**Header text update**: "Iniciar sesión" → "Accede a tu perfil" (warmer, less transactional).

### 14.8 Feature Cards & Footer Centering

Visual balance improvements made to the hero section and footer:

**Feature cards** (Calendario inteligente, Análisis de video, Métricas de progreso):
- Changed from left-aligned (`items-start`) to fully centered layout.
- Each card's title, icons, and description are now centered horizontally and vertically within their column.
- Improves visual hierarchy and makes each feature equally prominent.

**Footer 3-column grid** (logo/tagline, LEGAL links, SÍGUEME social):
- Changed from spread row (`items-start`) to centered-column grid layout with `items-stretch`.
- All three sections are horizontally centered within their columns and vertically aligned to the same height.
- Responsive: stacks to single column on mobile, maintains centering at all breakpoints.

**Code changes**: `public/index.html` lines ~374–401 (feature cards) and ~1223–1256 (footer).

### 14.9 Content placeholders still to fill

The *Sobre mí* section ships with `[EDITA: ...]` markers where personal claims belong (years of
experience, certifications) plus a photo placeholder. Grep before launching:

```bash
grep -rn "EDITA:\|EDIT:" public/index.html
```

---

## 15. Custom Routine Builder (Client-Gated Feature)

A trainer can enable clients to propose their own workouts from the calendar. This is a guided **mechanic → body part → muscle group → exercise selection → sets/reps** flow that results in a saved workout.

### 15.1 Trainer-side toggle

**Location:** Client profile → Restricciones tab → "Rutinas personalizadas" toggle.

**Database field:** `User.allowCustomRoutines` (Boolean, default `false`). Stored per client so each trainer can grant the feature on a per-client basis.

**API route:**
- `PUT /api/clients/:clientId` now accepts `{ allowCustomRoutines: boolean }` in the body. Trainer must be authenticated.

**UI rendering** (`app.js`, lines ~4107–4126):
- Toggle label: *"Permitir que [cliente] cree rutinas personalizadas desde su calendario"*
- Toggle state is reflected in a label showing "Activo" or "Inactivo".
- Save persists the flag along with other client settings (injured muscles, etc.).

### 15.2 Client-side trigger

**Location:** Client calendar → today's date cell (only today's cell).

**Button:** "¿Qué propones?" with a `+` icon. Appears **only if**:
1. The user is a **client** (not trainer viewing a client).
2. Today's date matches the current day.
3. Trainer has set `allowCustomRoutines: true` for that client.

**Flow:**
1. Client clicks "¿Qué propones?"
2. The modal opens with `window.showCustomRoutineModal(today)` (app.js, lines ~15307–15590).
3. Modal closes automatically after successful save; calendar re-renders the saved workout.

**Code:** Calendar cell rendering (`app.js`, lines ~14383–14406).

### 15.3 Modal workflow

**Step 1: Mechanic** — Single-select buttons: Push / Pull
- Determines exercise type bias; affects filtering in step 3.

**Step 2: Body Type** — Single-select buttons: Upper / Lower / Full Body
- Narrows the scope of exercises to suggest.

**Step 3: Specific Muscle Groups** — Multi-select grid (10 options):
- Pecho, Espalda, Core, Hombros, Biceps, Triceps, Quads, Hamstrings, Pantorrillas, Glúteos
- User selects one or more; unchecking a muscle removes its exercises from the list.

**Step 4: Exercise Selection** — Searchable list filtered by selected muscles.
- Fetches from `/api/exercises` endpoint (must exist; the feature assumes an exercise library is populated).
- Each exercise has a "+" button to add it to the selected set.
- Search is real-time; matches exercise names.

**Step 5: Configure Sets & Reps** — Table showing selected exercises.
- Each row: exercise name, input fields for Sets (number) and Reps (number or range), remove (✕) button.
- Modifying Sets/Reps updates the corresponding row immediately.
- Remove button deletes that exercise from the selection.

**Step 6: Save** — "Guardar rutina" button (disabled until at least one exercise is selected).
- POSTs to `/api/client-workouts` with the workout structure.
- Carries the client's ID from session and today's date.
- On success, clears modal and reloads the calendar so the new workout appears.
- On error, shows a toast with the error message.

**Modal state variables** (`app.js`, lines ~15378–15379):
- `selections: { mechanic, bodyType, muscles: [], exercises: [] }`
- `allExercises: []` — loaded from `/api/exercises` on modal init.
- Exercise filtering is recomputed whenever selections change.

**Code:** Full modal template and event handlers (`app.js`, lines ~15308–15590).

### 15.4 Endpoints required

| Method | Path | Auth | Body/Query | Response |
|---|---|---|---|---|
| `GET` | `/api/exercises` | any | — | All exercises as JSON array `[{ name, category, videoUrl, instructions }, ...]` |
| `POST` | `/api/client-workouts` | any | `{ clientId, date, title, exercises: [...], warmup?, cooldown?, isRest? }` | Created/upserted `ClientWorkout` document |
| `GET` | `/api/me` | any | — | Logged-in user profile, **must include `allowCustomRoutines` flag** |

**Note:** `/api/exercises` must exist for the modal's exercise search to work. If it returns an empty array, the modal will render with no exercises to select.

### 15.5 Key design decisions

- **Permission is per-client, not global.** A trainer can enable the feature for some clients but not others, giving fine-grained control.
- **The modal is fully client-side.** No server-side parsing or AI — just exercise library lookups and a standard workout save.
- **One day at a time.** The button only appears on today's cell, forcing an intentional one-day-at-a-time proposal flow (no bulk "propose a week").
- **Mechanic + body type + muscle groups cascade** to filter exercises, but the client can still select any exercise manually (no hard validation).
- **Sets/reps are text inputs**, not numbers, to allow ranges like "8–12" or freeform notes like "AMRAP".

### 15.6 Known limitations

- Exercise library (`/api/exercises`) must be seeded or populated before the modal is useful; an empty library renders an empty exercise list.
- No validation that the client's selection makes biomechanical sense (e.g., can't prevent a "Pull + Chest" combination).
- Sets/reps inputs are free-form text; no parsing of ranges or validation of numeric input. A client could enter "foo" and it would save.
- The feature has no analytics or history — the trainer doesn't see what proposals the client made, only the final saved workout.
- No real-time conflict detection (e.g., client proposes a workout while trainer is editing the same day).

---

## 16. Calendar Copy/Paste Improvements

### 16.1 Persistent Multi-Day Clipboard Chip

When a trainer copies multiple calendar days (single-day copy persists separately), a floating chip appears showing:
- Count of copied days
- Instruction: "usa 'Pegar'… · Terminar"
- **Terminar** button to explicitly clear the clipboard

**Behavior:**
- Survives page refresh via `sessionStorage.fbs_copiedMultiDay` (JSON stringified array of copied workouts with relative date offsets).
- Multiple pastes reuse the clipboard; the trainer can drop the same set of days onto as many start-dates as needed.
- Clicking "Terminar" clears the sessionStorage key and hides the chip.
- Copying **single day** clears the multi-day clipboard (one clipboard at a time).

**Code:**
- `renderCalendarClipboardChip()` (`app.js`, lines ~5206–5220) — renders the chip if `copiedMultiDayData.length > 0`.
- `clearCalendarClipboard()` — removes sessionStorage entry and hides chip.
- `copiedMultiDayData` stores relative offsets so paste on a different start-date shifts all days proportionally.

**UI:** Fixed-position chip at bottom of calendar area, styled to match program builder's clipboard chip for consistency.

### 16.2 Rest Day Color Fix on Paste

**Bug fixed:** When pasting a day containing "Descanso" (rest) or "Descanso Activo" (active rest), it was rendering as a gold workout card instead of the correct rest color.

**Root cause:** Paste handler wasn't checking the `isRest` flag before rendering the card.

**Fix** (`app.js`, lines ~8152–8200):
- **Descanso** now renders blue (`#93C5FD`) — distinct from workouts.
- **Descanso Activo** renders emerald (`#6EE7B7`) — matches the original design.
- Logic: before rendering a pasted day, check `if (pastedWorkout.isRest) { /* use rest colors */ }`.

**Visual impact:** Rest days are now visually distinct from workouts after pasting, matching the trainer's mental model.

---

## 17. Pricing & Nomenclature Updates

### Plan names (Spanish grammar)

**Change:** "Coaching Mensual" → "Coaching mensual" (lowercase `m` for adjective).

**Files updated:**
- `server.js` line ~4453 — `SIGNUP_PLANS[0].name`
- `public/index.html` lines ~420–424 — landing page plan card
- Translation keys `plan1Name` and `plan2Name` — both ES and EN
- `public/terminos.html` line ~91 — legal/terms reference

**Why:** Spanish style guide: adjectives are lowercase unless they begin a sentence. "Coaching" is a noun, "mensual" is the adjective modifying it, so it should be lowercase.

### About Me image height

**Change:** Removed fixed `aspect-[4/5]` ratio constraint; changed grid alignment from `items-start` to `items-stretch`.

**Effect:** The image in the Sobre mí section now scales to match the text column's height (both ~602px), creating visual balance without forcing an unnatural aspect ratio.

**Code:** `public/index.html` line ~478.

---

## 18. Client Exercise Swaps (same muscle group)

**The idea:** a client mid-workout can substitute a prescribed exercise for
another that trains the same muscles — the rack is occupied, a joint hurts, they
hate that movement. Before this, only the trainer could swap, from the two
*authoring* surfaces (program builder and workout editor). The client's own view
had no swap at all.

### Where the matching comes from

Tags live in `Exercise.category` (an array), with the literal `"General"`
filtered out as a placeholder rather than a muscle. Two exercises are
"alternatives" when they share **at least one** tag; results sort by tags in
common, then alphabetically.

### The placeholder tag silently disabled swapping for 141 exercises

Filtering `"General"` out has a consequence that is easy to miss: an exercise
whose only tag *is* `"General"` has no real tags at all, so `fromTags` comes
back empty, nothing can share a tag with it, and the route answers **422 "Ese
ejercicio no trabaja el mismo grupo muscular."** Not "no alternatives found" —
the swap is refused outright. The same exercise is also invisible as a
*destination* for every other swap.

On 2026-12-08 that was **141 of 375 exercises**, 38% of the library. A client
prescribed any of them had no substitutes whatsoever, which reads as the swap
button being broken rather than as a missing tag.

Fixed by extending `scripts/tag-exercises.mjs` until it matched all 141 (it
reached 102; the remaining 39 needed new rules) and applying it. The script only
touches exercises whose tags are `[]` or `["General"]`, so hand-tagging is never
overwritten, and it is safe to re-run.

Three of the pre-existing rules were also wrong:

- `kickback` sat in **both** the glute rule and the tricep rule, so the
  library's only kickback — `Single Leg Cable Kickbacks`, a glute movement —
  came out tagged `Triceps`, and would have offered a client a tricep press as
  a substitute for a glute exercise. Removed from the tricep rule; a real
  tricep kickback still matches via `tricep`.
- `cat cow`, `pigeon pose` and `good morning` missed purely on punctuation —
  the library writes `Cat-Cow`, `Pigeon's Pose`, `Goodmornings`.

**Verify with the route's own rule, not by eye.** Recompute `realTags` exactly
as the route does and count, for every exercise, how many others share a tag.
After the fix: zero exercises with no tags, zero with fewer than 9 substitutes,
357 of 375 with 16 or more. Before: 141 with zero.

**When adding exercises, tag them.** An untagged exercise is not a cosmetic
gap — it is a dead swap button for whoever gets prescribed it.

The logic is deliberately duplicated, not shared, because the two runtimes cannot
import each other:

| | Location |
|---|---|
| Web | `public/app.js` → `findSameMuscleAlternatives()` |
| Mobile | `lib/tags.ts` → `findSameMuscleAlternatives()` |
| Server | inline in the `/swap` route |

**Keep all three in sync.** The 31-tag vocabulary lives in `TAG_GROUPS` in both
clients and must stay identical.

### Why a dedicated endpoint

`PATCH /api/client-workouts/:clientId/:date/swap` takes `{ index, name }` and is
the *only* way a client changes their prescription.

It exists instead of letting the client PATCH `exercises` wholesale because the
picker list is a **suggestion**, not a constraint — the request is fully client
controlled. The route therefore re-checks server side that:

1. the slot exists on that day,
2. the replacement exists in the library,
3. the replacement **shares a tag** with what it replaces.

Only the name and `videoUrl` are taken from the library, never from the request
body, so a client cannot inject an arbitrary video URL.

### What the swap does and does not touch

- Rewrites **that date's slot only** — never the `Program`, never a future day.
  `sourceProgramId` is untouched, so a later re-sync still delivers the
  trainer's version.
- `instructions` (sets/reps) **carry over** — the prescription still applies.
- `results`, `rpe` and `isComplete` are **cleared** — they described a different
  movement.
- `swappedFrom` records the **first** original across repeated swaps, so the card
  always shows what the trainer actually prescribed, not the previous swap.
- Fires an `exercise_swapped` notification to the client's own trainer.

> `exercise_swapped` had to be added to the `type` enum on `NotificationSchema`.
> That enum is `required` with a fixed list, so an unregistered type is dropped
> by the `try/catch` in `createNotification()` **silently** — the swap would
> succeed and the trainer would simply never hear about it. Add new types there
> first.

### Video previews in the alternatives list

Client feedback: *"not everyone knows the exercises by name."* The swap list now
shows a **poster frame** per alternative plus a **play button**, on both
platforms. The row itself still selects; the play button is a separate control.

- Web: play calls the existing `window.previewExerciseVideo()` overlay.
- Mobile: play uses `Linking.openURL`, matching every other exercise video in the
  app. `expo-video` cannot play YouTube URLs and `react-native-webview` is not a
  dependency, so an in-app player is not an option here.

Two bugs surfaced while building this:

**1. Shorts had no thumbnails on web.** `getVideoThumbnail()` matched
`watch?v=`, `embed/` and `youtu.be/` but **not** `shorts/` — while mobile's
`videoThumbnail()` in `lib/tags.ts` always did. Of 236 library exercises (all of
which have a video), **131 are Shorts URLs**, so 55% of the library showed no
poster frame anywhere on the web, including the video library grid. The two
regexes are now identical — **keep them that way.**

**2. The video overlay opened behind the swap list.** `previewExerciseVideo()`
used `z-index: 9997/9998`, but the swap portal sits at `10000` (deliberately, to
escape the routine modal's overflow). Playing a video from the list would have
rendered it underneath. The overlay is now `10050/10051`.

### Related fix: the PATCH allowlist

`PATCH /api/client-workouts/:clientId/:date` previously did
`const patch = { ...req.body }` with no field filtering. The comments asserted
that clients only write results/RPE/completion, but nothing enforced it — a
hand-crafted request could rewrite `title`, `exercises`, `warmup`, anything.

Clients are now restricted to `CLIENT_WRITABLE`, and an incoming `exercises`
array is **merged** onto the stored one: only `results`, `isComplete` and `rpe`
are read off each entry, and every other field keeps its stored value. This is
what both clients already send when logging, so no existing flow changed.

---

## 19. Blog Cover Framing & Per-Article Deep Links

### Framing (`coverPos` / `coverZoom`)

Covers used to be cropped to 1200×675 **at upload time** with `crop: 'fill'`.
That discarded everything outside a centre 16:9 box, so there was nothing left to
reposition — the author got whatever Cloudinary's centre gravity chose.

Upload now uses `crop: 'limit', width: 2000`, which **only downscales and never
changes the aspect ratio**. Framing moved to display time, stored on the post:

| Field | Meaning |
|---|---|
| `coverPos` | CSS `object-position`, e.g. `"50% 35%"` |
| `coverZoom` | **0.3–3**, where **1 = fills the frame** |

Both default to the old behaviour (`"50% 50%"`, `1`), which is why **existing
posts needed no migration** — they render byte-identically.

### The rendering rule (three places must agree)

Zoom **below 1x must reveal more of the photo**, and `object-fit` cannot do that —
scaling a cover-fitted element just shrinks the same crop. So all three sites
compute explicit geometry from the image's natural dimensions:

```
s  = max(W/iw, H/ih) * zoom     // cover scale, then the zoom
dw = iw * s ;  dh = ih * s
left = -(dw - W) * posX ;  top = -(dh - H) * posY
```

The `left`/`top` formula handles both directions with no special case: above 1x
the leftover is overflow to hide, below 1x it is margin to sit in, and the same
expression centres correctly either way.

Below 1x the frame's **brand gradient** shows around the photo — the same
gradient a post with no cover at all uses, so it reads as deliberate.
On mobile there is no `expo-linear-gradient` (and no appetite for a new
dependency), so `CoverImage` uses the gradient's midpoint as a solid `#18181A`;
the gradient spans `#141416`→`#1C1C1E`, a difference of 8 per channel.

- `public/app.js` → `applyCoverFraming()` (admin preview)
- `public/index.html` → inline in the blog card builder (separate script scope, so
  it is a deliberate copy — **keep it in sync**)
- mobile → `components/CoverImage.tsx`

React Native has no `object-fit`/`object-position`, so `CoverImage` reproduces the
browser pipeline by hand: `Image.getSize()` for the natural dimensions, compute
the cover scale and the overflow distribution, then apply the zoom about the same
origin as a plain absolute offset. It falls back to `resizeMode="cover"` until the
natural size resolves — which is what the default framing looks like anyway.

### The admin editor

The 16:9 preview in `blog_content.html` is the same window the public card uses,
so it is genuinely WYSIWYG. Drag maths:

```js
coverX -= (dx / frameWidth) * 100 / coverZoom
```

Dividing by zoom keeps the gesture 1:1 with what the author sees as they zoom in.
Both axes clamp to 0–100.

### The two croppers

Both are the same UI pattern — a fixed viewport masking a draggable, zoomable
image — but they differ in **output**, and that difference is deliberate.

| | Profile picture | Blog cover |
|---|---|---|
| Viewport | circle, 192px | 16:9, full modal width |
| Markup | `ajustes_content.html` | `blog_content.html` |
| Model | px translate + `baseScale` | `object-position` % + zoom |
| Output | **destructive** — canvas → 400×400 JPEG | **non-destructive** — `coverPos`/`coverZoom` on the post |
| Re-editable later | no (re-upload to change) | yes, any time |

**Why destructive for avatars:** the photo is displayed in a dozen places
(sidebar, client rows, mobile header, notifications). Baking the crop in at
upload means every one of those sites keeps working with a plain `<img>` and no
framing logic. `POST /api/me/profile-picture` also uses a deterministic
`public_id` (`user_<id>`) with `overwrite: true`, so re-uploading replaces rather
than accumulates.

**Why non-destructive for covers:** there are only two display sites (landing
card, mobile reader), and the author benefits from re-framing without
re-uploading. This is also why the upload stopped cropping to 16:9 (see above).

They keep separate internal models because their outputs need different maths —
unifying them would mean rewriting the working avatar exporter for no gain.
**Do not "simplify" one into the other without a reason.**

The cover cropper writes to `draftX/draftY/draftZoom` and only commits to
`coverX/coverY/coverZoom` on **Aplicar**, so Cancel genuinely discards. Reopening
seeds the draft from the committed values.

### Mobile uses the OS cropper

`expo-image-picker` with `allowsEditing: true` plus an `aspect` gives the native
crop UI — pinch to zoom, drag to pan, fixed mask. It is used at `[1, 1]` for
avatars (`perfil.tsx`, `onboarding.tsx`) and `[16, 9]` for covers (`blog.tsx`).

That is genuinely better than a hand-rolled RN gesture cropper, so there is no
custom cropper on mobile. The consequence: a cover uploaded from the phone is
already cut to 16:9 and stores the default framing — **re-framing a cover is a
web-only action**. `components/CoverImage.tsx` still applies whatever framing the
web set.

### Gotcha: Tailwind is pre-compiled — dynamic classes silently do nothing

`public/output.css` is built by `npm run build:css`, which scans `./public/**/*.{html,js}`
for class names. **A class that only ever appears inside a JS template string is
not guaranteed to be in that file**, and an unknown Tailwind class fails silently
— no error, the property just never applies.

`aspect-video` bit exactly this way: the cover and placeholder bands collapsed to
the height of their content (a 12.5:1 sliver instead of 16:9), because
`aspect-video` is not in `output.css` and resolved to `aspect-ratio: auto`.

**Rule: for markup generated in JS, inline any layout-critical CSS** rather than
trusting a utility class to exist. That is why these bands carry
`style="aspect-ratio:16/9"`. The same reasoning already appears elsewhere in
`app.js` (the RPE button grid is inlined for this reason).

> Two pre-existing spots use `aspect-[3/4]` (`app.js:4035` and `app.js:14750`, both
> progress-photo tiles) and that class is **also absent from `output.css`**. They
> were not touched here, but they are very likely mis-sized for the same reason.

### No-cover placeholder

A post without a cover renders a branded 16:9 band (gradient + dumbbell icon)
rather than collapsing. This keeps every card the same shape, stops the text
sitting flush against the card's top edge, and matches what the mobile reader
(`app/articulos.tsx`) already did.

### Per-article deep links

There is **no standalone article page** — the landing page renders every post as
an expandable card. So "view this article" means "open the landing page focused
on it":

- each card gets `id="post-<slug>"` plus `data-slug`
- `focusPostFromHash()` runs on load and on `hashchange`: clears any active
  filter (a filtered-out card cannot be scrolled to), expands the card, scrolls,
  and flashes a gold ring for ~2.4s
- the admin Blog list opens `/#post-<slug>` in a new tab; drafts show a toast
  instead, since they have no public page

> **Gotcha:** the landing page scrolls inside `#auth-screen`, **not** the window —
> `body` is `overflow-hidden`. `window.scrollTo` does nothing here.
> `scrollIntoView` works because it walks to the nearest scrollable ancestor, but
> it is called with `behavior: 'auto'` deliberately: the container sets
> `scroll-behavior: smooth`, and animating ~6500px on arrival is both slow and
> fragile (the animation is rAF-driven and stalls in a backgrounded tab).

---

## 20. Performance: why a client's phone got hot

A client reported their phone heating up while using their profile in the
browser. Two always-on canvas loops were responsible.

### The main offender: the topographic particle background

`#topo-canvas` lives inside **`#dashboard-container`**, not the landing page — so
it renders behind the logged-in dashboard for the entire session. It ran:

- a fixed **180 × 180 grid = 32,400 points** per frame
- each point doing 4 trig calls plus a **22-level contour search**
- then a depth sort and a canvas `arc()` + `fill()` per visible dot
- via `requestAnimationFrame(animate)` with **no stop condition of any kind**

Measured in-browser on a desktop, one frame of just the grid+contour maths cost
**18.6 ms**. At 60 fps that is **~1116 ms of work per second** — more CPU time
than exists in a second, on hardware far faster than a phone. It was pinning a
core permanently.

**Fixes:**

1. **Removed entirely on phones, tablets, low-core machines and
   `prefers-reduced-motion`** (`canvas.remove()` then `return`). It is decoration
   behind content; it is not worth a client's battery.
2. **Grid scales with the canvas** instead of a flat 180² — 13,456 points at
   1280×720 (2.1 ms/frame).
3. **Capped to ~30 fps** and **stopped on `visibilitychange`**.

Net on desktop: **1116 ms/s → 63 ms/s (~18×)**. On phones: **zero**.

> The small-screen test guards on a **positive** width
> (`vw > 0 && vw <= 900`). A viewport reported as `0` — prerender, hidden frame,
> a pane that has not laid out — is not a phone, and treating it as one strips
> the background from desktops too.

### The second offender: the clock dial

`window.clockDrawLoop` redrew an 800×800 canvas — gear paths, 60 markers, 60
numerals — on **every animation frame**, while its content only changes **once
per second**. It now early-returns unless a key built from the values that
actually drive the drawing has changed:

```
clockMode | stopwatch second | timer second | clock s:m:24hr
```

Verified: 3 redraws over 3 simulated seconds at 60 fps (was 180); **59 of 60
frames skipped**, no visual difference. The key is built from the *driving
values*, not wall-clock time — keying on `Date.now()` would let a running
stopwatch's dial drift up to a second out of phase.

### Rule

Any `requestAnimationFrame` loop in the shell (`index.html`) or in a long-lived
module runs for the whole session. Give every one of them a stop condition, a
frame cap, and a reason to exist on mobile.

---

## 21. Exercise videos are bound to the exercise NAME

### Auditing which videos a client can actually watch

A non-empty `videoUrl` does not mean there is a video. On 2026-12-08 all 375
exercises had one, yet four were unwatchable. The app plays these in an
**iframe embed**, so a dead or private link shows the client an error box —
which is indistinguishable from having no video at all.

`scripts/check-exercise-videos.mjs` classifies the whole library:

- **MISSING** — `videoUrl` blank.
- **BAD_ID** — a value is there but no YouTube id can be parsed from it. One
  exercise had the *exercise name* pasted into the video field.
- **DEAD** — the id parses but YouTube won't serve it. Checked against the
  public oEmbed endpoint (no API key); 371 of 374 returned 200.

**Do not "verify" an embed by loading `youtube.com/embed/<id>` in a headless
browser.** It returns *Error 153* for every video, working ones included,
because of the missing referrer — a control video proved the test worthless.
The discriminating check is the watch page's `playabilityStatus`: a healthy
video has a real `<title>` and `playableInEmbed: true`, a private one reports
`LOGIN_REQUIRED`, and a deleted one `ERROR`.

`scripts/prune-videoless-exercises.mjs --from <report.json>` deletes them, dry
run by default, and **refuses to run with `--apply` unless `--backup <file>`
is also given**. It prints the blast radius first, which is the number that
matters: deleting a library row does not blank anyone's calendar (ClientWorkout
stores name and videoUrl **by value** on the slot), but it does permanently
disable the **swap button** for every client holding that slot, because the
swap route looks the original up in the library and 422s when it is gone.


**The bug (fixed 2026-09-21).** In the program builder, type "Machine Abductions", pick it from
autocomplete — its library video attaches to the row. Change your mind and switch to a different
exercise, and the *previous* exercise's video URL stayed on the row.

**Why it was dangerous, not just untidy.** Opening the video modal on that row pre-fills the URL
from `data-video` and the name from the row's name input — so you got the **old URL** with the
**new name**. Saving posts to `POST /api/library`, which is an **upsert by name**
(`server.js`, `Exercise.findOneAndUpdate(nameFilter, fields, { upsert: true })`). One click and the
new exercise is created — or an existing library entry is **overwritten** — pointing at the wrong
video. That is why the videos kept having to be re-entered.

**Root cause.** Every code path that attached a video was written as *set-if-present*:

```js
// public/app.js — autocomplete pick, BEFORE
if (picked.videoUrl) {
    videoBtn.dataset.video = picked.videoUrl;   // ...and no else branch
}
```

Picking an exercise **with** a video worked. Picking one **without** a video left whatever was
there before. The same shape appeared in three places: the builder's autocomplete pick, the
warm-up/cool-down item autocomplete, and plain typing — which never touched the video at all.
(The `swap-exercise-btn` handler was already correct: `chosen.videoUrl || ''`.)

**The fix — ownership.** A video now remembers which name it belongs to:

| Where | Field |
|---|---|
| Builder rows (DOM) | `data-video` + **`data-video-for`** on `.open-video-modal` |
| Warm-up / cool-down items (state) | `item.videoUrl` + **`item.videoFor`** |

```js
const syncRowVideoToName = (rowEl, name) => {
    const videoBtn = rowEl.querySelector('.open-video-modal');
    const url   = videoBtn.dataset.video || '';
    const owner = videoBtn.dataset.videoFor || '';
    if (url && videoBelongsToName(owner, name)) return;   // still the right video

    const lib = findExerciseInLibrary(name);
    if (lib?.videoUrl) setRowVideo(rowEl, lib.videoUrl, lib.name);
    else if (url) setRowVideo(rowEl, '', '');             // stale -> drop it
};
```

Called on every name change (typing, autocomplete pick, swap). The resulting behaviour:

| Action | Result |
|---|---|
| Pick an exercise with a video | Video attached, owner recorded |
| Switch to an exercise **without** a video | **Old video cleared** |
| Switch to another exercise **with** a video | Swapped to the new one |
| Clear the name entirely | Video dropped — no orphan URL |
| Re-type the **same** name (any case, extra spaces, trailing `:`) | Video kept |
| Assign a **custom** video, then edit sets/reps | Video kept |
| Assign a custom video, then change the **name** | Video replaced or cleared |

Name comparison goes through `exerciseNameKey()`, so `"Machine Abductions:"` from a markdown
import still matches the library entry.

**Second line of defence.** `checkVideoDuplicate()` gained a branch it was missing entirely: if the
library already has an exercise with **this name** and a **different** video, saving is destructive
and now asks first ("¿Reemplazarlo con este?", `danger: true`). The pre-existing check only warned
when the *URL* matched a different exercise — the genuinely destructive case had no guard at all.

> **Lesson: a set-if-present branch with no `else` is a bug whenever the field it guards can
> already hold a stale value.** `if (x) target = x;` reads as "only update when we have something,"
> but what it actually means is "keep the previous value when we don't" — and the previous value
> belonged to something else. When one field derives from another, either recompute it on every
> change or record what it derives from so you can tell when it has gone stale.

**Files:** `public/app.js` — `videoBelongsToName` / `setRowVideo` / `syncRowVideoToName` /
`syncItemVideoToName` (near `findExerciseInLibrary`), the `.exercise-name-input` `input` handler,
both autocomplete pick handlers, `updateRoutineWarmupItem` / `updateRoutineCooldownItem`, the video
modal's apply paths, and `checkVideoDuplicate`.

### The prune, and what a prune cannot reach (2026-12-08)

Angel's rule: **no video attached = removed from the exercise library.** The literal test found
nothing — all 375 rows had a non-empty `videoUrl`. The *useful* test is whether the link plays,
because the app renders these in an **iframe embed**, so a dead link shows the client an error box,
which is worse than no video at all. `scripts/check-exercise-videos.mjs` checked all 374 YouTube
links against the public oEmbed endpoint and found four bad ones; `scripts/prune-videoless-exercises.mjs --apply`
removed them. Library: 375 → 371.

| Removed | Defect | Surviving twin |
|---|---|---|
| Dumbbell Wide Grip Chest Supported Row | the *exercise name* was pasted into the video field | Wide Grip Chest Supported Row |
| Single Leg Dumbbell Deadlifts | video is private (`LOGIN_REQUIRED`) | Single Leg Dumbbell Romanian Deadlifts |
| Single Leg Romanian Deadlift | same private video | Single Leg Dumbbell Romanian Deadlifts |
| Weighted Swiss Ball Crunches | video deleted (`ERROR`) | *none — no swiss-ball movement survived* |

Three of the four were **duplicates of an exercise that already had a working video**, which is
also how they came to be broken: the duplicate was created by hand and the video field was filled
in carelessly. That is the shape to expect from a library maintained through a UI.

**The part that surprised me: deleting the library row fixes nothing a client can see.** Both
consumers store the exercise **by value**, not by reference:

```
ClientWorkout.exercises[] -> { name, videoUrl, ... }
Program.weeks[].days{}[]  -> { name, video,    ... }
```

So after the prune the library was clean while **9 client slots still rendered the dead embed** and
**7 program templates were still set to stamp that dead link onto every new client assigned to
them.** A prune is not a repair. `scripts/repair-dead-video-slots.mjs` rewrites those copies to the
surviving twin — dry run by default, and `--apply` refuses to run without `--backup`. It resolves
every target against the live library first and aborts if a target is missing or has no usable
video, so a typo in its map cannot recreate the bug it exists to fix.

> **Lesson: denormalised copies do not participate in a delete.** Storing by value is the right
> call here — a client's logged history must not change because the library changed underneath it —
> but it means "remove it from the library" and "stop showing it to people" are two different jobs,
> and only the second one is what anybody actually asked for. Whenever a field is copied rather
> than joined, a cleanup needs a second pass over every copy, and the copies are where the user-visible
> damage lives.

The one thing the prune *did* cost: the swap route looks the original up in the library and returns
422 when it is gone, so until the copies are repaired those slots have a dead ⇄ button. See §18.

---

## 22. Live Sessions (WebRTC video calls)

A trainer can video-call a client from inside the web app. **Media never touches the server** —
audio and video flow browser-to-browser (or through a TURN relay). The server handles
introductions and bookkeeping only: a few KB per call.

Full build narrative in `docs/07-live-sessions-webrtc.md`; the teaching version is
`~/Desktop/Coding Crash Courses/WebSockets Crash Course.md`.

### Pieces

| File | Role |
|---|---|
| `signaling.js` | WebSocket signaling server, attached at `/rtc` |
| `server.js` | `CallSession` model, `resolveCallTarget()`, `GET /api/rtc/ice`, `GET /api/calls` |
| `public/live-session.js` | Everything browser-side: media, overlay, peer connection, resilience |
| `public/app.js` | `connect()` at login, logout teardown, the "Sesión en vivo" button, the Sesiones tab |

### The HTTP server had to change

`app.listen()` creates an `http.Server` internally and never hands it back — and a WebSocket needs
that object to attach an `upgrade` listener:

```js
const server = http.createServer(app);
attachSignaling(server, { CallSession, resolveCallTarget, createNotification });
server.listen(PORT, ...);
```

Dependencies are **injected** rather than imported: `server.js` already imports `signaling.js`, so
importing back would be a circular import, and ESM hoisting would leave the model `undefined` at
evaluation time. Injection also makes the authorization logic testable against a fake model with
no database.

### Auth happens at the upgrade, and only there

`cookieParser()` does **not** run on an upgrade request — an upgrade never enters the Express
router — so `signaling.js` parses the `Cookie` header itself and calls `jwt.verify` before
`handleUpgrade()`. `{ noServer: true }` is what makes rejecting possible: once the handshake
completes you are speaking a different protocol and there is no clean way to send a 401.

### Every relayed frame is re-authorized

The server never forwards a message just because it arrived. For each `rtc:*` / `call:peerstate`
frame it reloads the `CallSession`, proves the sender is `callerId` or `calleeId`, checks the call
is still live, and forwards **only** to the other participant — rebuilding the frame from an
allowlist with a server-derived `from`. Without that check any logged-in user could inject an SDP
offer into any call by guessing an ObjectId, and an SDP offer controls where media flows.

### Two authorization rules, deliberately

| Question | Rule |
|---|---|
| May A **call** B? | `resolveCallTarget()` — superadmin → anyone; client → their own trainer; trainer → their roster (**and `trainerId == null` legacy clients**) |
| May A **read** B's call history? | `canTouchClient()` — the same rule as every other client-data endpoint |

Calling is not one-directional (a client may call their coach back), so it needed its own rule.
Reading history *is* ordinary data access, so it reuses the ordinary one.

### Race guards

`finishCall()` ends a call with a **conditional update** — the filter includes the status it
expects:

```js
CallSession.findOneAndUpdate(
    { _id: callId, status: { $in: ['ringing', 'active'] } },   // <- the guard
    { $set: { status, endedAt, endedBy, failureReason, durationSec } },
    { new: true }
);
```

A callee declining at the same instant the 45-second ring timer fires would otherwise both
succeed, both notify, and the second would overwrite the first. The loser gets `null` and does
nothing. Same pattern on `accept`, which matters when a client has two tabs open.

### Timers live on the server

A ring timeout in the caller's browser dies with the tab, leaving a row stuck at `ringing` forever
— which then blocks both users from ever calling again via the busy check. So the 45-second ring
timeout and the 20-second disconnect grace are server-side.

Server timers don't survive a **restart** either, so the busy check is **time-bounded**: a
`ringing` row older than the ring timeout is restart debris and is ignored. The system self-heals
instead of needing a cleanup job.

### The call UI cannot be a module

`updateContent()` does `mainContentArea.innerHTML = ...` on every navigation. A `<video>` inside
it would be destroyed the moment the user clicks a nav item, taking the `MediaStream` with it.

The overlay is therefore appended to `document.body` at `z-[150]` — above the app (max `z-[120]`)
and the password modal (`z-[100]`), **below toasts (`z-[200]`)** so in-call feedback stays visible.
That constraint is the feature: the trainer can open the client's programa or nutrición *while
talking to them*.

### The ICE candidate queue

Candidates arrive before the peer's SDP has been applied. Calling `addIceCandidate()` before
`setRemoteDescription()` **resolves** throws `InvalidStateError` and the candidate is lost — which
produces a call that connects *sometimes*. Candidates are queued until `remoteReady` (set **after**
the await) and then drained in order.

### TURN

`GET /api/rtc/ice` (authenticated) calls the provider server-side — credentials must never reach
the bundle, since anyone holding one can use the relay as free bandwidth on your bill. Cached 5
minutes, 4-second timeout, and **degrades to STUN-only** on any failure or when unconfigured, so
local dev works with no credentials. STUN stays first in the list so ICE prefers the free path.

Provider swap = one function, `fetchIceServers()`. Env: `TURN_APP`, `TURN_API_KEY`, optional
`TURN_API_URL`.

**Verifying it:** on one LAN, ICE always finds a direct path and never touches the relay, so a
working call proves nothing. Force it:

```js
LiveSession._forceRelay(true);    // iceTransportPolicy: 'relay'
```

Every candidate must then come from TURN. If the call connects, TURN works.

### Resilience

- `disconnected` → **wait 5s** (most heal on their own); `failed` → ICE restart immediately
- ICE restart re-gathers on the **existing** connection, keeping the media tracks. **Only the
  caller restarts** — both restarting produces glare. Capped at 3, budget reset on every healthy
  connect, ICE config refreshed first because TURN credentials expire on long calls.
- A **byte-based stall watchdog**, because `iceConnectionState === 'connected'` coexists happily
  with a frozen frame. Warns at ~3s, restarts at ~9s. Backgrounded peers are exempt, or every
  hidden tab would trigger a reconnect.
- `call:peerstate` tells the peer when a tab backgrounds (iOS Safari suspends video encoding).

### Known limits

> ⚠️ **Single instance only.** `signaling.js` keeps `peers` as a `Map<userId, Set<WebSocket>>` in
> **this process's memory**. Run two Railway instances and two users on different instances cannot
> find each other — calls silently fail to ring, with no error anywhere. The fix is a Redis pub/sub
> adapter so `sendToUser` publishes instead of writing directly. **Do not scale past one instance
> without it.** The invite rate limit is per-instance for the same reason.

> ⚠️ **Web only.** `react-native-webrtc` needs an EAS dev build, which is the same thing blocking
> push notifications. Do both in one pass.

> ⚠️ **1:1 only.** Group calls need an SFU — mesh P2P scales quadratically.

No recording: it would add storage and egress cost plus a consent question on top of the progress
photos already held.

---

## 23. The bottom action rail

**The bug (fixed 2026-09-23).** Seven different bottom-of-screen elements each positioned
themselves at `fixed bottom-6 left-1/2 -translate-x-1/2`. Any two on screen together landed in
*exactly* the same place, and the one underneath was unreachable — including **"Terminar"**, which
is the only way out of copy mode, and **"Deshacer"**.

| Element | Kind |
|---|---|
| `copy-selection-bar` | persistent — "N días seleccionados" |
| `calendar-clipboard-chip` | persistent — Copiado + Deshacer + Terminar |
| `calendar-undo-pill` | persistent — Deshacer |
| `program-clipboard-chip` | persistent — Copiado + Terminar |
| 3× inline pills | transient — "guardado en la librería", "Día copiado" |

The code had already noticed the symptom and worked around it in one spot — the undo pill hides
itself when the clipboard chip is showing, because that chip renders its own Deshacer. That
workaround is now unnecessary but harmless.

**The fix.** One shared container, `ActionRail` (`public/app.js`, next to the toast system). Chips
no longer position themselves; they are children of the rail:

- **Horizontal row**, newest inserted **first** so it enters on the left and pushes older chips
  right. On screens under 720px it becomes `column-reverse` — a row of 300px chips cannot fit on a
  phone — keeping the newest nearest the thumb.
- **Overflow wraps upward** (`flex-wrap: wrap-reverse`). Plain `wrap` would push extra rows *below*
  the bottom edge where they can't be reached.
- **Transients are capped** (3) and the oldest is evicted. **Persistent chips are never
  auto-evicted** — dropping "Terminar" would strand the user in copy mode with no way out.
- **FLIP animation** so the shove is visible: measure every chip, mutate, then play the delta back.

Chips keep their ids, so existing `getElementById(...).innerHTML = ...` re-render code and
`.remove()` calls work unchanged. Re-adding a chip already in the rail leaves it in place — chips
re-render on every state change and must not jump to the front each time.

### Two gotchas worth remembering

> ⚠️ **`position: fixed; left: 50%` caps an element's shrink-to-fit width at `100vw - 50vw`.**
> The rail was half the viewport wide and wrapped to a second row with four chips that would have
> fit on one — while `max-width: calc(100vw - 16px)` sat there looking correct and doing nothing.
> Fix: `left: 0; right: 0; justify-content: center`, no transform.

> ⚠️ **Never make a DOM removal depend on an animation callback.** `remove()` originally did the
> real work in `anim.onfinish`. An animation callback can simply never arrive — a throttled
> background tab, `prefers-reduced-motion`, a browser that skips it — and then the chip stays on
> screen forever, which is the exact complaint the rail exists to fix. The removal is now on a
> `setTimeout`; the animation is decoration, the timer is the contract. Every `el.animate()` call
> here is wrapped in `try/catch` for the same reason.

**z-order:** rail `90` — above page content, below the live-session overlay (`150`) and the
bottom-right toast container (`9999`), so neither is ever covered.

`showToast()` is unchanged: it stacks vertically at bottom-**right** and never collided with these.

---

## 24. Blog dates: publication vs revision

**Reported (2026-09-24):** "when I edit the blogs, the publication date gets updated."

**What was actually happening.** `publishedAt` was never changing — the PATCH route already
preserved it. The live data showed it stable since June. What readers saw was the appended
**"· Actualizado 3 sept 2026"**, driven by Mongoose's automatic `updatedAt`.

And that date was not an edit. Both older posts carried `updatedAt: 2026-09-03 00:13` **identical
to the minute** — a schema migration (the `coverPos` / `coverZoom` addition) had touched every
document, and the public site duly announced that two articles had been revised that day.

> **`updatedAt` is a database fact. "Actualizado" is an editorial claim.** Any write bumps the
> first: a cover repositioned, a category renamed, a migration backfilling a field. Only a change
> to what the reader reads should bump the second. Conflating them makes the site lie.

### The fix

**New field `contentUpdatedAt`**, set only when `title`, `excerpt` or `content` actually differ:

```js
const contentChanged =
    (title   !== undefined && title   !== existing.title) ||
    (content !== undefined && content !== existing.content) ||
    (excerpt !== undefined && excerpt !== existing.excerpt);
if (contentChanged) update.contentUpdatedAt = new Date();
```

`index.html` reads `post.contentUpdatedAt` for the "Actualizado" suffix instead of `updatedAt`.
Existing posts have it `null`, so the label simply disappears until a genuine edit — which is the
correct state for two posts whose only "change" was a migration.

**`publishedAt` is now editable.** A date field in the blog editor (`blog_content.html`), with a
"Hoy" shortcut. Precedence in the PATCH route:

1. An explicit date from the editor always wins — corrections and back-dating
2. Otherwise stamp it only the **first** time the post goes live
3. An ordinary edit never touches it

### The timezone trap, twice

> ⚠️ **A bare `YYYY-MM-DD` parses as UTC midnight.** `new Date('2026-05-25')` is
> `2026-05-25T00:00:00Z`, which in Puerto Rico (UTC-4) is **24 May at 20:00** — so picking 25 May
> would publish the post dated the 24th. `parseDateInput()` pins bare dates to local noon.

> ⚠️ **`toISOString().slice(0,10)` is wrong for filling a `<input type="date">.`** The input
> speaks LOCAL time; `toISOString` converts to UTC first. A post published 25 May at 23:30 in
> Puerto Rico is 26 May in UTC, so the editor would show the wrong day and silently save it back.
> `toDateInput()` builds the string from `getFullYear()/getMonth()/getDate()`.

Both directions verified: a 23:30 local post round-trips as 25 May, where the naive version
returns 26 May.

**Verified:** 14/14 server (back-dating, body edit preserves the date, cover/category edits are not
revisions, unpublish→republish preserves, garbage dates ignored) + 12/12 UI. The test created and
then deleted its own post; no test data left behind.

---

## 25. Routine generator — Phase 1: library enrichment

The generator is deliberately **deterministic**: no AI at runtime. A routine is a
constraint-satisfaction problem, and a filter that *guarantees* it never picks an exercise using
equipment a client lacks beats a model that *usually* doesn't. It's also instant, free, offline-
capable, reproducible, and can explain every pick.

**The bottleneck was never the algorithm — it was the data.** Survey of the live library before
this phase:

```
exercises ................ 261
  has a video ............ 261 (100%)
  tagged with a muscle ...   0 (  0%)   <- muscleGroupId empty on every document
  tagged push/pull .......   2 (  1%)
```

The rich `MUSCLES` taxonomy in `app.js` (20+ muscles with group, push/pull type, origin,
insertion, neighbours) was entirely unused. Only `category` was populated, and it mixes body parts
("Piernas"), individual muscles ("Quadriceps") and movement patterns ("Empuje") in one flat list.

### New Exercise fields

| Field | Values | Why the generator needs it |
|---|---|---|
| `pattern` | squat, hinge, lunge, push_h, push_v, pull_h, pull_v, carry, core, rotation, isolation, mobility, cardio | Split templates are built from **patterns**, not muscles — "every session needs a hinge and a horizontal push" is how programming actually works |
| `role` | compound / accessory / isolation | Ordering within a session, and the set/rep prescription |
| `equipment` | `[String]` | Filter by what the client owns |
| `unilateral` | Boolean | Affects set counts and session length |
| `secondaryMuscles` | `[String]` | Weekly volume accounting |

`muscleGroupId` already existed; it is finally populated.

### The equipment vocabulary is not arbitrary

Tokens mirror the **client** equipment object exactly — `dumbbells[]`, `plates[]`,
`kettlebells[]`, `cables[]`, `stations.{barra,banco,prensa,squat}`,
`other.{bands,trx,mat,pullup,treadmill,bike,row,box}` — so the generator answers "does this client
own what this exercise needs?" with a direct lookup and no translation layer. Picking the
vocabulary that matches data you already collect is most of the design work.

### `scripts/enrich-exercises.mjs`

Same conventions as `tag-exercises.mjs` (which fills `category` and is untouched):

```bash
node scripts/enrich-exercises.mjs                 # DRY RUN — prints, writes nothing
node scripts/enrich-exercises.mjs --gaps          # list only what NO rule matched
node scripts/enrich-exercises.mjs --field=pattern # one field at a time
node scripts/enrich-exercises.mjs --apply         # write
```

Everything is derived from the exercise **name**. "Barbell Bench Press" already contains every
fact required — deriving it once, offline, into columns is what keeps the generator pure.

**Coverage after three rule-tightening passes:**

| | first pass | after tightening |
|---|---|---|
| pattern | 88% | **100%** |
| primary muscle | 79% | **90%** |
| equipment | 66% | 67% |

The remaining 27 with no muscle are stretches, mobility drills, warm-ups and conditioning
(Foam Roll, Cat Cow, Burpees, Pogo Jumps, Side Shuffles) — things with no single prime mover.
That is the correct answer, not a gap. Exercises with no equipment tokens need no equipment.

Three rules from the final pass are worth noting because they encode real programming judgement
rather than just matching a word:

```js
// A bridge IS a hip hinge — so "Glute Bridge" and "Hip Bridge and Reach" land in
// the hinge slot, not in isolation.
[/…|hip hinge|bridge|…/, 'hinge'],

// A thruster is a front squat into an overhead press; the PRESS is what defines
// the upper-body pattern it fills.
[/…|push press|thruster|…/, 'push_v'],

// warm-up / massage / balance drills resolve to mobility, and this rule sits
// BEFORE the isolation rule — so "Rotator Cuff Warm Up" becomes mobility rather
// than a working isolation set, which is what it actually is in a session.
[/…|warm ?up|massage gun|percussion|airplane|reach over/, 'mobility'],
```

Verified with 20 spot checks that the broader rules did not steal anything: `Jump Squat` is still
`squat` (not `cardio`), `Box Jump` is `cardio`, `Flat Bench Press` is still `push_h/chest`.

> **Data finding:** the library contains both **`Reverse Threadmill Walk`** and **`Reverse
> Treadmill Walk`** — the same exercise entered twice, one with a typo. The cardio rule matches
> both spellings so neither is left untagged, but the duplicate itself should be merged.

Two rules did most of the lifting:

```js
// A bare "press" that reached here is not overhead (push_v matched first) and not
// a leg press (squat matched first) — so it is a horizontal push. Catches
// "Incline Dumbbell Press", "Decline Press", "Machine Press"…
[/\bpress(es)?\b/, 'push_h'],

// A name rule is always preferred, but a pattern already implies its prime mover.
const PATTERN_MUSCLE = { push_h:'chest', push_v:'shoulders', pull_v:'lats', ... };
```

### Safety contract — proven, not asserted

Verified against a throwaway collection so the real library was never touched (14/14):

- **Only fills empty fields.** A hand-set `muscleGroupId: 'glutes'` on a Romanian Deadlift survives
  even though the rule would say `hamstrings` — while the empty fields beside it are still filled.
- **Safe to re-run.** A second `--apply` writes zero documents and changes nothing.
- **`--field=` is isolated.** Filling `pattern` leaves `role` untouched.
- `ENRICH_COLLECTION` is a documented test seam that points the script at a scratch collection.

> ⚠️ **Not applied to production.** The script is dry-run by default for a reason: 261 documents
> is a large write and the tags deserve a read-through first. Run `--gaps`, then `--apply`.

### Known taxonomy gap

After the final pass this is the **only** exercise a rule genuinely cannot resolve:
`MUSCLES` has no **adductors** or **abductors**, so "Machine Adductions" cannot be tagged
correctly. `abduction` currently maps to `glutes` (anatomically defensible — gluteus medius);
adduction has no home. Add both ids to `MUSCLES` before Phase 4 if adductor work should be
programmable.

### What Phase 1 does NOT include

No generator yet. Next: split templates (Phase 3), the slot-filling engine with equipment and
injury filters (Phase 4), the prescription table (Phase 5), and a trainer UI that **pre-fills the
existing builder for review** rather than writing programs directly (Phase 6).

---

## 26. Why Stripe — and what it costs

### The honest history

**No formal comparison was ever made.** Searched for it on 2026-09-25 and found nothing: the
commit is `ac0a97d "Stripe integration."` (3 May 2026) with an empty body, and neither
`TECHNICAL.md`, `README.md`, `ADMIN-GUIDE.md` nor `docs/05-self-serve-signup-and-payments.md`
records a rationale. Stripe was the default reach, not the winner of an evaluation.

Written down now so the question has an answer next time.

**Native PayPal was added later (June 2026) for two specific reasons**, and this *is* recorded —
in `docs/05`:

> *"PayPal-through-Stripe takes Stripe's cut and is region-limited for subscriptions. A native
> integration sends money straight to the trainer's PayPal."*

So the sequence was: Stripe first, then PayPal bolted on when paying Stripe's cut on PayPal
transactions became annoying and Stripe's PayPal-for-subscriptions turned out not to cover the
region.

### Why it should stay

Not inertia — the subscription plan depends on recurring billing being done well, which is
Stripe's strongest area, and the webhook/provisioning layer is built around it. Switching would
mean rebuilding exactly the part that most needs hardening
(see `docs/PAYMENTS-LAUNCH-AUDIT.md`).

### The part that isn't Stripe

**ATH Móvil is not supported by Stripe**, and it is how a large share of clients in Puerto Rico
actually pay. It is handled entirely outside the processor: a manual `Payment` record plus a
payment handle on the trainer profile.

So the real stack is **"Stripe for cards and subscriptions, manual for local methods."** That
split does more work than the Stripe-vs-PayPal question ever did, and any future payments
decision should start there.

### Fee arithmetic

To net `N` after a processor fee of `p` percent plus `f` fixed:

```
charge = (N + f) / (1 - p)
```

The intuition people get wrong: you cannot just add the percentage back. Adding 2.9% to $95 gives
$97.76, which nets $94.73 — short, because the fee is charged on the *higher* amount.

Rates used below (verify against your own dashboard; they change and vary by account):
domestic card **2.9% + $0.30**, international **+1.5%**, Stripe Billing on recurring
payments **+0.5%**.

| To net $95/mo | Charge | Fee |
|---|---|---|
| Domestic card | **$98.15** | $3.15 |
| Domestic + Billing 0.5% | **$98.66** | $3.65 |
| International card | **$99.69** | $4.69 |
| International + Billing | **$100.21** | $5.21 |

At the current **$95.00** the trainer keeps **$91.94** domestic / $90.52 international.
At the current one-time **$260**, keeps **$252.16** domestic.

> ⚠️ **This is arithmetic, not pricing advice, and it ignores tax.** Puerto Rico IVU may apply to
> personal-training services — confirm with an accountant before setting a public price. Stripe
> Tax is not enabled.

---

## 27. Nutrition logs: appending without overwriting

**Question that started it (2026-09-25):** a client logs one food in the morning and another in
the afternoon — same date. Separate logs, or one?

**Already one.** The save is an upsert keyed on `(clientId, date)`, so there is exactly one
document per client per day and `meals` is an array of groups inside it. Confirmed against live
data: 133 logs, **0** duplicate `(clientId, date)` pairs.

### The real problem underneath

Both clients sent the **entire** `meals` array on every change and the server `$set` it. Last write
wins — so a stale tab, or a second device, silently erased whatever the other had added. No error,
no clue. Same family as the "array-replacing saves" gotcha in the handoff notes.

### The fix: appends the server owns

```
POST /api/nutrition-logs/food      { clientId, date, mealName, foods: [...] }
POST /api/nutrition-logs/exercise  { clientId, date, entries: [...] }
```

The client sends only what it is **adding**. Nothing it holds can overwrite anything it has not
seen. The old full-replace route stays for edits, deletes and reordering, where replacing really
is the intent.

### Three attempts, and why the first two were wrong

This took three goes, and the failures are the useful part.

**Attempt 1 — read, modify in JS, write back, with retries.** Ten simultaneous appends: **three
survived.** Each writer saved its own stale copy over the others. The retry loop hid the problem
rather than solving it; there is no number of retries that makes read-modify-write safe.

**Attempt 2 — atomic `$push`, with a read-modify-write fallback for creating a new meal group.**
Worse: **3/10**. The fallback's conditional update did not `$inc` the revision, so its guard never
guarded and every concurrent caller clobbered the rest. *A guard you don't increment is not a
guard.*

**Attempt 3 — no read-modify-write anywhere.** Every step is one atomic operation:

```js
// push into an existing group
{ clientId, date, 'meals.name': group },
{ $push: { 'meals.$[g].foods': { $each: list } } },
{ arrayFilters: [{ 'g.name': group }] }

// create the group — $ne means exactly one concurrent caller can win
{ clientId, date, 'meals.name': { $ne: group } },
{ $push: { meals: { id, name: group, foods: [...list] } } },
{ upsert: true }
```

Losers of the create race fall through to the push and land normally.

### The totals were wrong even when the data was right

With all the foods stored correctly, the calorie total was still **one food short** under load. The
recompute was `findOne` → sum in JS → `$set`, which *looks* idempotent but is not: a recompute can
read the document **before** another append's push lands and write its stale sum **after** it.

Totals are now computed **inside** the update, with an aggregation pipeline, so the read and the
write are one atomic step:

```js
NutritionLog.findOneAndUpdate({ clientId, date }, [{ $set: {
    calories: sumMacro('calories'), protein: sumMacro('protein'),
    carbs: sumMacro('carbs'), fat: sumMacro('fat'),
    rev: { $add: [{ $ifNull: ['$rev', 0] }, 1] },
} }], { new: true });
```

`$convert` with `onError: 0` because foods store macros as **strings** (`"156"`), and `$isArray`
guards because `meals` defaults to `{}`.

> Deliberately not `$inc`-ing a delta: that is also atomic, but rounding each delta drifts from the
> true sum over many appends. Recomputing from the stored state cannot drift.

### Stale-overwrite guard on the old route

`NutritionLog.rev` increments on every write. A client that sends `baseRev` gets **409 plus the
current document** instead of clobbering; a client that omits it keeps the old behaviour, so the
apps can adopt it independently without a flag day.

### Also added

`{ clientId: 1, date: 1 }` **unique** — one log per client per day. The append routes upsert
concurrently, and without it two simultaneous first-writes could create two documents for the same
day. Checked for duplicates before adding: none.

**Verified: 22/22**, including 12 concurrent appends into an existing group, 12 creating a group,
10 on a brand-new day, 8 concurrent exercise appends, and mixed food+exercise load — every food
stored, every total exact.

### Both clients now send appends

The server being safe only pays off once the apps stop sending the whole day back. Both do now.

**Web** — `public/app.js` gained `appendFoodsToMeal(mealIndex, foods, { toast })`. It pushes
optimistically so the food appears instantly, POSTs only the new items, then **adopts the document
the server returns**:

```js
const saved = await res.json();
if (Array.isArray(saved?.meals)) {
    mealsData = saved.meals;          // the server's version wins
    nutritionRev = saved.rev ?? nutritionRev;
    renderMeals(); recalcTotals();
}
```

Adopting is the point. Re-rendering from the response is what makes a food added on the phone
*appear* on the website mid-session instead of being erased by the next save. All four add paths go
through it: the AI text parser, search/barcode scan, the personal food library, and saved combos.
On a network failure it falls back to the old full save, so a bad request never loses what the user
just typed.

**Mobile** — `app/(app)/(tabs)/nutricion.tsx` got the same treatment, via `appendFoods()` and
`adoptLog()`. Six add paths (manual entry, saved combo, AI suggestion, barcode scan, parsed text,
personal food) now send only what they are adding. Two other things were quietly dangerous there:

| Path | Was | Now |
|---|---|---|
| Drinking water | Sent `meals` alongside `water` — every sip rewrote the day's food from a possibly stale copy | `persistWater()` sends `{ water }` only |
| Adding an exercise | Sent the whole `exercise` array | `appendExercise()` sends one entry |
| Removing an exercise | Full replace, no guard | Full replace **with `baseRev`** — genuinely rewrites the array, so this is correct |

`revRef` is a **ref, not state**: the save callbacks have to read the newest revision, not the one
captured when the component last rendered.

With both clients converted the 409 guard is live, and `persistLog` became dead code on mobile and
was removed — meals there are append-only.


---

## 28. Opening a section in a new tab

**Symptom.** Right-click a nav button → "Open in new tab" → a wall of raw HTML. No styling, no
data, nothing works.

**Three causes stacked on top of each other.**

1. The section files are **fragments**, not pages. `clientes_content.html` begins
   `<div class="space-y-8 pb-10">` — no `<html>`, no `<head>`, no stylesheet, no script. The SPA
   fetches them and injects them into the shell; a browser asked to render one directly has nothing
   to work with.
2. The nav links pointed **straight at those files** (`href="/clientes_content.html"`). A left click
   was intercepted by JS, so nobody noticed — but the middle click, the right-click menu and the
   copied link all used the raw href.
3. `express.static` is mounted near the top of `server.js` and the SPA catch-all near the bottom, so
   static wins: the fragment was served long before any fallback could redirect it.

**The fix, in three parts.**

All 17 nav `href`s became hash routes (`#/clientes`, `#/client_nutricion`, …), so the URL a user
copies or opens in a new tab is one the app can act on.

`stateFromHash()` reads the address bar back into app state on load, and the hash **beats**
`sessionStorage` in `router()` — a deep link must win over wherever you were last time:

```js
const mod = RESTORABLE_MODULES.has(raw) ? raw
          : (RESTORABLE_MODULES.has(`${raw}_content`) ? `${raw}_content` : null);
```

A hash is user-supplied input, so `moduleAllowedFor(role, mod)` gates it: a client following
`#/clientes` must not get the trainer roster shell, where every API call behind it would 403.

And a middleware **before** `express.static` catches old bookmarks and shared links:

```js
const navigating = req.get('Sec-Fetch-Mode') === 'navigate'
                || req.get('Sec-Fetch-Dest') === 'document';
if (!navigating) return next();      // the SPA's own fetch() — hand over the fragment
return res.redirect(302, `/${hash}`);
```

`Sec-Fetch-Mode` is the whole trick. It distinguishes "the user put this in the address bar" from
"a script asked for this file", so the redirect fixes navigations without breaking the module
loader, which still needs the bare fragment.

### Why `#/` and not `/clientes`

Module loading uses **relative** fetches — `fetch(`${moduleToLoad}.html`)`. Under a real pathname
like `/clientes`, a relative fetch resolves against `/`, and any deeper path would break it
entirely. Hash routing keeps the document at `/` no matter where the user is.

### The bug the fix introduced

`library_content.html` is an orphan — its contents were folded into `programas_content` and nothing
links to it — so it is in the redirect allowlist but has **no module in the router**. It redirected
to `#/library`, which `stateFromHash()` cannot resolve: a blank frame instead of raw markup. Fixed
with a `NO_MODULE` set (the two dashboards plus `library_content`) that redirects to the shell.

That is two lists in two files that must agree, which is exactly the kind of thing that silently
drifts. So:

```bash
npm run check:routes
```

`scripts/check-routes.mjs` re-derives `SPA_PARTIALS`/`NO_MODULE` from `server.js` and the module
table from `public/app.js` and asserts every server slug resolves in the client router, both ways.
It needs no server and no database. **Run it after adding a section.** 59 checks, all passing.


---

## 29. Caching and load: compression, query bounds, autoIndex

Three fixes, all cheap, all measured. None of them is a cache — FbS still has no caching
*layer*. They are about not sending, not fetching and not building what nobody asked for.

### Compression

There was none. Mounted first in the stack so it wraps everything below it:

```js
app.use(compression({
    filter: (req, res) => res.getHeader('Cache-Control')?.toString().includes('no-transform')
        ? false
        : compression.filter(req, res),
}));
```

`compression.filter` is the library's own default — it skips images, video and anything already
compressed, because re-zipping a JPEG only burns CPU. The added rule lets a response opt out with
`Cache-Control: no-transform`.

Measured:

| | Before | After |
|---|---|---|
| `app.js` | 1,051 KB | 227 KB |
| The whole shell | 1,308 KB | 285 KB |
| A workout-history JSON response | 973 KB | 12 KB |

**Why this does not break the Stripe webhook.** That route needs the raw *request* body to verify a
signature, and compression only ever touches the *response*. The two never meet. Verified: an
unsigned POST still returns 400 from Stripe's own verifier.

`Vary: Accept-Encoding` comes along automatically, which matters — without it a shared cache could
hand a gzipped body to a client that cannot read it.

### Bounding the queries

`GET /api/client-workouts/:clientId` returned **every workout ever**, hydrated, with the full
`exercises` array in each document. One document per client per day means it grows forever, and the
mobile Inicio tab refetches it *on every focus*. Three bounds:

```
?from= / ?to=    date window; `from` defaults to 400 days ago (the furthest any screen looks —
                 the streak walks are capped at 400). NO default `to`: programs are assigned
                 ahead, so the future must stay visible. ?from=1970-01-01 opts back into everything.
?limit=          hard backstop, default and max 1000. No request can be unbounded.
?fields=summary  drops `exercises`, returns `exerciseCount` instead.
```

`summary` is **opt-in** on purpose. The trainer's calendar caches whole documents into
`window._calendarWorkouts` for copy/paste, and the client-detail editor needs the exercises to edit
them. Only the two screens that render dates and flags use it: mobile Inicio (needs nothing else)
and Programa (needs a count).

The combined effect on the app's hottest request, for a client with 700 days of history:

```
before:  973 KB   (everything, uncompressed)
after:     4 KB   (windowed + summary + gzip)
```

Also capped, all newest-first with `.lean()`: workout logs (500), body measurements (500), personal
foods (500), saved meals (300), invoices (500/1000). `.lean()` skips Mongoose document hydration,
which buys nothing on a read-only JSON response.

> **Bounding is not pagination.** These endpoints now refuse to return unbounded data, but there is
> no cursor — record 501 is not on a next page, it is unreachable. That is a deliberate trade for
> now (nobody is near these numbers) and the honest thing to know about it. The notifications feed
> is the one endpoint that paginates properly.

### autoIndex off in production

```js
const IS_PROD = process.env.NODE_ENV === 'production';
mongoose.set('autoIndex', !IS_PROD);
```

Mongoose's default is ON: every boot, it walks each schema and issues `createIndex` for whatever the
code declares. That is how the broken `sparse` payment indexes reached production before anyone had
reviewed them (§ 26). Index changes are now a deliberate step:

```bash
SYNC_INDEXES=true npm start
```

which syncs and exits **without binding a port** — the real app is usually already holding it when
you go to run this. `syncIndexes()` also DROPS indexes the schemas no longer declare, and it only
tells you *after* it has done so. Hence a preview:

```bash
SYNC_INDEXES=dry npm start     # lists what would be created / dropped, changes nothing, exits
SYNC_INDEXES=true npm start    # the real thing
```

`dry` uses Mongoose's `Model.diffIndexes()` per model and prints each `would CREATE` with the
schema's options (name, TTL, partial filter — `diffIndexes` itself only reports the key) and each
`would DROP`. It also forces `autoIndex` off even in development, where Mongoose would otherwise
create every index the moment the models load and a "preview" would not be one.

**Both are one-off commands, not settings.** Any value of `SYNC_INDEXES` makes the process exit
instead of listening, so setting it as a permanent Railway variable would make the site fail to come
up on every deploy.

Verified on an isolated database: dry on an empty DB changes nothing in either `development` or
`production` mode (0 indexes created); `true` then `dry` reports 0/0; a planted old
`createdAt` TTL index (the ATH Móvil bug) and a stray index are reported as DROP/CREATE by `dry`,
still present after it, and removed by `true`; a normal boot still listens.

### The bug this uncovered — ATH Móvil signups were being deleted

Turning autoIndex off and running the sync by hand made an error visible that had been swallowed on
every boot for months:

```
PendingSignup: An existing index has the same name as the requested index.
  requested: { createdAt: 1 }, expireAfterSeconds: 86400,
             partialFilterExpression: { kind: { $in: ["order","subscription"] } }
  existing:  { createdAt: 1 }, expireAfterSeconds: 86400
```

`PendingSignupSchema` declared the TTL **twice**:

```js
createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 },   // ← builds createdAt_1
…
PendingSignupSchema.index({ createdAt: 1 }, {                           // ← also wants createdAt_1
    expireAfterSeconds: 60 * 60 * 24,
    partialFilterExpression: { kind: { $in: ['order', 'subscription'] } },
});
```

Both auto-generate the name `createdAt_1`. Mongo cannot hold two specs under one name, the
field-level one is applied first, and the partial one failed silently every time.

**What that meant in practice.** The partial filter exists so ATH Móvil rows are *spared* — a bank
transfer can easily take more than a day to confirm, and the comment in the code says exactly that.
With the unfiltered index winning, ATH Móvil pending signups were swept after 24 hours. A client who
pressed "ya envié el pago" and whose transfer landed slowly would vanish, and with them the
trainer's ability to confirm and provision the account. A paying customer, silently lost.

Fixed by dropping the field-level `expires` and naming the real index explicitly, so a future
field-level `expires` collides loudly instead of quietly replacing it:

```js
PendingSignupSchema.index({ createdAt: 1 }, {
    name: 'pendingsignup_ttl_paypal_only',
    expireAfterSeconds: 60 * 60 * 24,
    partialFilterExpression: { kind: { $in: ['order', 'subscription'] } },
});
```

Verified behaviourally, not just structurally: three rows three days old — `order`, `subscription`
and `athmovil`. After Mongo's TTL monitor ran, the two PayPal rows were gone and the ATH Móvil row
survived.

**This needs `SYNC_INDEXES=true` run against production** to take effect; the schema change alone
does not touch the index that is already there.

### Verified

24 checks against an isolated local database seeded with 731 workouts — default window, future
workouts still included, `?from=1970-01-01` escape hatch, explicit windows, limit cap, junk params
falling back to defaults, the summary projection's shape and size, gzip on the wire, and every
capped endpoint still answering.


---

## 30. Two bugs in `invoice.paid`, found by turning Stripe on

Both surfaced during the first real test payment (2026-09-26), and the second one
only existed *because* of the fix for the first.

### Bug 1 — the field Stripe deleted

`invoice.paid` opened with `if (!invoice.subscription) break;`. Stripe **removed
`subscription` from the Invoice object** in API version `2025-03-31.basil`, moving it to
`parent.subscription_details.subscription`.

The webhook endpoint's API version is configured **per endpoint in the dashboard**, entirely
separate from the `apiVersion` this file pins for outgoing calls. The FbS endpoint was created on
`2025-11-17.clover`, so `invoice.subscription` was `undefined` and the handler bailed on its first
line — then fell through to `res.json({ received: true })` and returned **200**.

That 200 is the whole lesson. **A 200 means "my server did not crash," not "my server did the
work."** The test payment's delivery log showed two green 200s and looked perfect; one of them had
done nothing at all.

Month 1 was fine regardless, because `checkout.session.completed` creates the account and the
invoice. The failure would have appeared in month 2 as invoices silently missing from Facturación
while Stripe kept charging the card.

```js
const subscriptionId = invoice.subscription
    || invoice.parent?.subscription_details?.subscription
    || null;
if (!subscriptionId) break;
```

### Bug 2 — the coin flip that fix would have unmasked

The handler decided "first cycle or renewal?" by reading the existing row's status:

```js
if (existing.status !== 'paid') { /* cycle 1: mark it paid */ }
else                            { /* renewal: create a new row */ }
```

On a new subscription Stripe emits `invoice.paid` **and** `checkout.session.completed` within the
same second, and **does not guarantee their order.** The test signup happened to deliver
`invoice.paid` at 12:13:34 and `checkout.session.completed` at 12:13:35 — invoice first, so it
found no row and did nothing.

The other order is a duplicate invoice. `provisionSignupAccount` writes the row with
`status: 'paid'` and no `stripeInvoiceId`, so `invoice.paid` arriving second would find a paid row,
read that as "must be a renewal", and bill the client a **second invoice for month 1**.

This had never fired, because Bug 1 made the handler bail before reaching it. **Shipping the Bug 1
fix alone would have introduced duplicate invoices on roughly half of all new signups** — a fix
turning into a regression, hidden behind a green test.

The answer is not to infer the cycle at all. Stripe states it:

```js
const isFirstCycle = invoice.billing_reason === 'subscription_create';
```

`subscription_create` → cycle 1: stamp the invoice id on the existing row for dedupe, or do nothing
if `checkout.session.completed` has not landed yet (it is about to create the row itself, already
paid). Anything else → a renewal: create a row for the new period.

### Verified

9 cases: both event orderings on cycle 1, redelivery of each, the month-2 renewal, renewal
redelivery, the pre-basil Invoice shape, and a non-subscription invoice. All pass.

### The transferable lesson

Two independent signals said this integration was healthy — a green test payment and two 200s in
the delivery log. Both were true and neither meant what it looked like. When a handler's failure
mode is `break`, success and silence are the same HTTP response, so the status code cannot
distinguish them. Where that matters, assert on the *state the handler was supposed to change*,
not on the response it returned.


### Three layers, deliberately overlapping

After both bugs, `invoice.paid` refuses a duplicate three separate ways. They are listed in the
order they run, and each one knows less than the one before:

| Guard | Catches | Knows about |
|---|---|---|
| `stripeInvoiceId` lookup | Stripe redelivering the *same* invoice | Event delivery mechanics |
| `billing_reason` | The cycle-1 race with `checkout.session.completed` | Stripe's own semantics |
| Subscription + `periodLabel` | **Anything else** | Nothing — only "does this month already exist?" |

The third is deliberately ignorant. It cannot be fooled by a misread field or an event ordering
nobody anticipated, because it does not reason about Stripe at all — it asks whether this client
already has an invoice for this month on this subscription, and if so records nothing and logs it.
A phantom invoice in a client's history costs trust; a warning line in the log costs nothing.

It is scoped per subscription, so two different clients both paying in October are unaffected.
Verified: 6 cases, including a different invoice for the same period (blocked), a genuine new month
(recorded), and another client's same-month renewal (recorded).

### What this does NOT protect against, and does not need to

**None of this can cause or prevent a double charge on a customer's card.** Stripe charges the
card, once per billing period; this code only *records* what Stripe reports afterwards. The failure
mode these guards address is a phantom row in Facturación — inflated revenue figures and an
invoice the client never actually paid. Real, worth preventing, and not the same thing as taking
someone's money twice.


---

## 31. Two routines for one day (the alternative block)

**The need.** A client who might not make it to the gym needs a second option for the same day —
the full session, and the version he can do at home.

**Why not simply add a second workout.** `ClientWorkout` has a unique index on
`{ clientId, date }`. One document owns the day, and the whole system leans on that: nine
server-side `findOne({ clientId, date })` lookups, ten places where the web calendar does
`_calendarWorkouts[date] = workout`, five in the mobile app's `byDate[date]`, plus program
auto-sync, which maps one program day onto one calendar date. Dropping that index would be a
refactor of everything that touches a workout, and the calendar's whole mental model — one cell,
one routine — would have to change too.

So the day still owns one document. It just carries a second exercise list.

```js
alternative: {
    label:     { type: String, default: '' },   // "En casa", "Sin equipo"
    exercises: [WorkoutExerciseFields],
},
chosenBlock: { type: String, enum: ['main', 'alternative'], default: 'main' },
```

### One exercise shape, used twice

`WorkoutExerciseFields` was extracted and is now used by both `exercises` and
`alternative.exercises`. The alternative is a real workout, not a note — it logs results, per-set
notes, per-exercise RPE and completion exactly like the main block. Sharing one definition is the
only way to guarantee the two never drift apart as fields get added.

### Who may write what

The existing split holds: the trainer owns the prescription, the client owns their results. So:

- `alternative` joined `PRESCRIPTION_FIELDS`, which means a trainer editing it flags `manualEdit`
  and a later program re-sync preserves the customization.
- `chosenBlock` joined `CLIENT_WRITABLE`. Picking the gym routine or the at-home one is the
  client's call, not a change to what was prescribed.
- The per-exercise results merge was factored into `mergeResults()` and applied to **both**
  blocks. Writing it once is deliberate: a copy-pasted second version is exactly how the
  alternative would have quietly become the less-guarded path.

Verified: a client can write results, RPE and completion into the alternative, and **cannot**
rename its exercises, change their prescription, edit the label, or append new ones.

### Omission is not deletion

```js
if (alternative !== undefined) { update.alternative = { … }; }
```

Every caller that predates this field — the program push, both copy/paste paths, the mobile day
editor — sends no `alternative` at all, and none of them is trying to delete one. Only an explicit
empty list removes it. This guard is the difference between the feature working and a program
re-sync silently wiping the trainer's work.

### The editor is reused, not duplicated

`editorExercises` is always "the block currently on screen". Switching stashes the visible array
into the block being left and loads the one being entered, so add, reorder, superset-link, video
attach and autocomplete all work on the alternative with no extra code.

Saving reads through `editorBlockArrays()` rather than the stashes directly — otherwise saving
while the alternative is open would write a stale main block, and vice versa.

**The bug this shape caused.** `renderWorkoutEditorUI()` has a fast path: when the panel already
exists it swaps only the exercise list and returns. The switcher lived above that in the header, so
clicking "En casa" loaded the alternative's exercises while the tab highlight stayed on
"Principal" — the editor was showing one block and claiming to be on the other. Fixed by
extracting `editorBlockSwitcherHtml()` and rendering it on both paths. Caught in the browser, not
in review; a partial-render path is easy to forget precisely because the part you changed does
update.

### What the client sees

Nothing at all, on a normal day. The toggle renders only when `alternative.exercises` is non-empty,
so every existing client's view is byte-identical to before.

When there is one: **Elige tu rutina de hoy**, two buttons, and the exercise list below swaps.
The choice is persisted before the view re-renders, so closing the app and coming back reopens the
routine they actually started. Results already logged against the other block stay where they are —
switching picks a routine, it never discards work.

### Verified

23 server checks (storage, the omission guard, the client's write boundary in both directions,
clearing, and that the day is still exactly one document), plus a full browser pass on a local
instance: the trainer switcher, a save made from inside the alternative preserving both blocks, and
the client toggle persisting `chosenBlock` and swapping the exercises.


---

## 32. Why the role guard went inside the fetch

A client logging in produced three `403 Forbidden` responses and a
`console.error("Error cargando clientes")` on every page load. `/api/clients` is
trainer/admin/superadmin only, and a client has no roster.

The interesting part is **where** the fix belongs. Three 403s looked like three different
trainer-only endpoints being called; the network log said otherwise — it was `/api/clients` three
times, reached by three unrelated paths: `loadData()` at sign-in, the activity feed's
`if (!clientsCache.length)`, and the `clientsCache.length === 0` check in the calendar.

Patching those three call sites would have worked and would have been wrong. There are seven
callers of `fetchClientsFromDB()` in the file, and the next one added would have reintroduced the
problem silently. The guard belongs where the knowledge is:

```js
const fetchClientsFromDB = async () => {
    if (loadSession()?.role === 'client') return;
    …
};
```

`clientsLoadFailed` deliberately stays `false`. Nothing failed — and flipping it would render the
trainer-facing "retry loading clients" state to a client who was never meant to see it.

**Why this was worth fixing at all.** It was cosmetic: the catch handled it and nothing broke. But
three red errors on every single client page load is three errors a real failure now has to hide
behind. Console noise has a cost that only shows up the day you are debugging something else.

Verified in a clean browser session both ways: a client login makes **zero** `/api/clients`
requests and logs no errors; a trainer login still fetches it and the Clientes table renders.


---

## 33. Activating and deactivating trainers

The Entrenadores table already rendered an Activo/Inactivo badge and filtered on it — the badge
just wasn't clickable. Making it one surfaced something bigger.

### Why this did NOT reuse `PUT /api/clients/:id`

That route already accepts `isActive`, so reusing it was the obvious move. Its guard is
`canTouchClient()`:

```js
const client = await User.findById(clientId).select('trainerId');
if (client.trainerId == null) return true;          // legacy / unassigned
```

Every **trainer** record has no `trainerId`. So that `return true` meant any trainer could edit any
other trainer through the clients route — and the allowlist on that route includes `email`, which
together with password reset is an account-takeover path.

Not theoretical. Before the fix, a plain (non-superadmin) trainer deactivated the superadmin with
one `PUT` and got a **200** back.

Two changes:

1. **A dedicated route.** `PATCH /api/trainers/:id/active`, `requireSuperadmin`, which refuses any
   target that is not a trainer and refuses to let you deactivate yourself. Locking yourself out of
   your own platform should take more than a mis-click on your own row.
2. **The clients route now checks the target's role.** `/api/clients/:id` is for clients; a
   non-client target is refused with 403. Self-edits stay allowed — the UI already sends those to
   `/api/me`, and refusing them here would change behaviour for no security gain.

### What "inactive" actually means

Worth stating plainly, because it is less than it sounds, and it is the **same** for clients:

| Effect | Inactive? |
|---|---|
| Shows as Inactivo, filterable in the list | yes |
| Cannot be called in a live session (`TARGET_INACTIVE`) | yes |
| **Blocked from logging in** | **no** |
| **A deactivated CLIENT** is locked out of everything except paying (§ 42) | yes — clients only; trainers are not gated |
| Their clients reassigned, or data touched | no — nothing cascades |

`POST /api/auth/login` checks the password and nothing else: not `isActive`, not `isDeleted`. So
"deactivating" is a bookkeeping state and a live-session gate, not an access revocation. That is
pre-existing behaviour for clients, and the trainer toggle mirrors it deliberately rather than
quietly redefining what the word means in two places at once. **If it should block login, that is a
one-line change to the login handler — but it changes what deactivating a client means too, so it
is a decision, not a fix.**

### UI

Web: the badge is a button, except on your own row where it stays a dimmed `span` with a tooltip —
mirroring the server guard so the UI never offers something the API will refuse. Mobile: the status
dot became a `Pressable` with `hitSlop` (a 7pt dot is not a touch target), nested inside the row's
own Pressable so tapping the dot toggles instead of opening that trainer's roster.

Deactivating asks for confirmation; activating does not. One direction takes something away from a
working account, the other gives it back.

Both clients flip the status filter back to "Todos" afterwards — deactivating while filtered to
Activos would otherwise make the row vanish and read as a deletion.

### Verified

24 checks across two suites: the happy path both directions, the self-guard, non-trainer targets,
a plain trainer getting 403, a client getting 403, input validation, the closed hole, and that
nothing cascades to the trainer's clients. Plus a regression suite proving ordinary client editing
still works — a trainer deactivating their own client, editing other fields, and the superadmin
editing any client. Then a browser pass: own row non-clickable, confirm dialog on deactivate,
no confirm on activate, filter reset, and the database matching the table.


---

## 34. Two programs over the same dates

**What happened.** A program was assigned to a client who already had one running over those dates.
`pushProgramToCalendar` POSTs each day to `/api/client-workouts`, which does
`findOneAndUpdate({clientId, date}, …, {upsert: true})` — a full replace of the day. A month of
programming was overwritten, silently, with no warning and no undo. The `isProtectedWorkout` guard
that exists for program *re-sync* was never on the initial assign path.

### Why not simply allow many workouts per day

The obvious fix is to drop the `{clientId, date}` unique index and let a date hold N workouts. That
is a large, risky change: nine server-side `findOne({clientId, date})` lookups, ten places where
the web calendar does `_calendarWorkouts[date] = workout`, five in the mobile app's `byDate[date]`,
plus program auto-sync, which maps one program day onto one calendar date. Every cell in the
calendar would also have to become a list.

The day already had somewhere to put a second routine: the `alternative` block (§ 31), built for
exactly this shape — a gym session and an at-home session on the same day, with the client choosing.
What was missing was a way to fill it from a whole **program** instead of day by day.

So: a second program now lands in the alternative slot. One `ClientWorkout` still owns the day, the
unique index stays, and nothing else had to change.

**The limit, stated plainly: two programs per date range, not N.** That covers gym-vs-home, which is
the actual use case. A third would need the index change above — scoped in
`docs/N-PROGRAMS-REFACTOR.md`, including why the recommended shape is `routines: []` on one
document rather than dropping the index, and why doing it before the mobile app reaches the stores
is materially cheaper.

**Known gap:** program re-sync finds client days by the TOP-LEVEL `sourceProgramId`, so editing a
program that was assigned to the alternative slot does not propagate to clients already holding it.
Cheap to fix on its own — see § 6 of that document.

### The pieces

**`slot: 'alternative'` on the POST.** A separate branch that writes only
`alternative.{label,exercises,sourceProgramId,…}`. It could not reuse the normal path: that one
rebuilds the whole day from the body (`exercises || []`, `title || ''`), so a partial payload would
blank the main block — the very overwrite this feature exists to prevent.

**Provenance on the alternative.** `sourceProgramId`/`sourceWeek`/`sourceDayNum`/`manualEdit`,
mirroring the main block, so the slot knows which program filled it.

**A choice before anything is written.** `chooseProgramSlot()` counts how many of the incoming
program's days land on dates that already have content. No overlap, no question. Overlap, and a
dialog offers:

- *Añadir como segunda rutina* — keeps what is there; the client picks each day. **Listed first.**
- *Reemplazar lo existente* — the old behaviour, now red, explicit, and chosen rather than assumed.

Replace affects the **main** routine only; a second routine the trainer set up deliberately is left
alone. Remove it from the day editor's alternative tab.

**Rest days are skipped in the alternative slot.** The slot stores a label and exercises, so a rest
day would write an *empty* alternative — which reads as "no second routine" and would wipe one
already there. If the second program rests on a day, that day simply shows the first program's
routine.

**The calendar renders one card per routine.** `cardHtml(block, …)` instead of a single hard-coded
card, with `data-block` so `toggleWorkoutExpand()` expands the right one. Sky blue marks the second
routine; an `ELEGIDA` badge marks the one the client picked, and only appears when there are two to
pick from. Warm-up and cooldown belong to the day, not to a routine, so the second card shows
neither rather than repeating them.

### The hole this uncovered

Writing the `slot` branch meant asking who may POST a workout at all. The answer was: anyone.

`POST /api/client-workouts` ran on `authenticateToken` alone, and `assertOwnership` passes any
client acting on their own id. **A client could POST their own date and replace the title and every
exercise they had been prescribed.** The PATCH route guards this carefully — its comments describe
the exact attack — but POST was missed when that hardening was done.

Verified before the fix: a client POSTed over a trainer-written day and got a 200 with their own
content stored. Now `authorizeRoles('trainer','admin','superadmin')`; every real caller is a trainer
flow (program push, day editor, copy/paste, the mobile client-detail screen), so nothing legitimate
lost access.

### Verified

21 server checks: both slots written independently, assigning B leaving A intact, **re-assigning A
leaving B intact**, the alternative upserting onto a date the main program skipped, one document per
day still, the client's write boundary in both directions, and the closed POST hole.

Browser, end to end: Program A assigned; Program B over the same dates raising
*"3 días ya tienen rutina"*; choosing *second routine* and both surviving in the database; the cell
showing two independent dropdowns that each expand to their own exercises; the client's view
offering both program names and persisting the choice; and *Reemplazar* still replacing.

Regression pass on the cell renderer, which is on every existing client's calendar: an ordinary
one-routine day renders one card with no badge, a rest day is untouched, a two-routine day renders
two.


---

## 35. Re-sync had to learn about the second program

Shipping two programs per day (§ 34) left auto-sync behind, in two ways — one annoying, one
destructive.

### It was not a query bug

The obvious reading was that `syncProgramToClients` matched only the top-level `sourceProgramId`,
so days holding a program in the alternative slot were never found. True, but not the cause.

Sync iterates **clients**, not workouts:

```js
const clients = await User.find({ 'assignedProgram.programId': program._id });
```

and `User.assignedProgram` is a **single object**. A client assigned a second program was never
linked to it, so sync never visited them at all. Fixing the workout query alone would have changed
nothing — the first test run proved it, failing six checks that all traced back to this.

The fix is a second link, `assignedProgramAlt`, written by the same route with a `slot` parameter,
and sync visiting a client for either one. Which link matched also decides two things that used to
be guessed: the dates to lay the program out on, and the slot its days belong in — so a program
assigned as the second routine stays the second routine when it later gains a day, instead of
quietly displacing the client's primary program.

### The destructive half

Step 2 of sync removes days dropped from a program:

```js
await ClientWorkout.deleteOne({ _id: w._id });
```

One document owns the day, and after § 34 that document can hold **two** programs. So removing a
day from Program A deleted the whole document — taking Program B's routine on that date with it.
An edit to one program silently destroying another program's work, with no warning and no undo.

Now the slot is cleared rather than the document, whenever the other slot still has a routine:

```js
if ((w.alternative?.exercises?.length || 0) > 0) {
    w.title = ''; w.exercises = []; /* … clear this program's slot … */
    w.chosenBlock = 'alternative';   // only one routine left to do
    await w.save();
} else {
    await ClientWorkout.deleteOne({ _id: w._id });
}
```

A day that only ever had one routine still deletes outright, exactly as before.

### Why the alternative needs its own protection rule

`isProtectedWorkout()` could not be reused. It reads `isComplete`, `isMissed` and `rpe`, which are
**day-level** — they mean "the client engaged with the routine they chose". Applying them to the
alternative would freeze it the moment the client completed the *primary* routine, so edits to the
second program would stop reaching anyone who had done their first workout that day.

`isAltProtected()` therefore checks the alternative's own `manualEdit` and logged results, and only
consults the day-level flags when `chosenBlock === 'alternative'`.

### Also

- The **coverage banner** (`/assignment-status`) counts both links. It tells the trainer who
  receives edits automatically; without this it would have warned about clients who are in fact
  being kept up to date.
- The calendar no longer renders an empty "0 ejercicios" card when a day's primary slot was cleared
  and only the second routine remains.

### Verified

15 checks: editing the second program reaching the client, editing the first still working and
leaving the second alone, **removing a day from A leaving B's routine intact** (the data-loss
case), removing a day from B clearing only the alternative, a single-routine day still deleting
outright, logged results protecting the alternative from a sync, and completing the *primary* not
freezing the alternative.

Browser pass: assign Gimnasio, assign En casa as the second routine, both links recorded, then edit
En casa and watch it reach the client's second slot with the primary untouched.


---

## 36. Mobile parity for two programs — and a data-loss bug it exposed

The web got two-programs-per-day in § 34 and the sync fix in § 35. Mobile had the *client* half
already (the toggle in `hoy.tsx`), but the **trainer** half was missing — and mobile has its own
program-assignment flow in `cliente/[id].tsx`, which still had the original overwrite bug: it
POSTed each day with no slot and no overlap check, so assigning a second program replaced the first
exactly as the web used to.

Brought to parity:

- **The overlap check and chooser**, as a three-button `Alert`: *Añadir como segunda rutina*,
  *Reemplazar lo existente* (destructive), *Cancelar*. Counted against the history already loaded
  on that screen, so no extra fetch.
- **`slot` on every day write and on the auto-sync link** — the link matters as much as the days,
  because sync visits a client once per link (§ 35).
- **Rest days skipped** in the alternative slot, same reasoning as the web.
- **A `Principal` / `<alternativa>` switcher in the day editor**, rebinding the existing exercise
  list rather than duplicating it, so add, remove and the equipment check work on both blocks.
- **Historial rows** show `o <nombre> · N ej.` and mark the chosen routine.

### The bug this uncovered

The mobile day editor's save did this:

```js
const clean = exercises.map((e) => ({ name: …, instructions: … })).filter((e) => e.name);
```

`BuilderExercise` is typed `{name?, instructions?}`, but the objects it is handed come from the
server carrying `videoUrl`, `isSuperset`/`supersetHead`, and the client's own `results`,
`isComplete` and `rpe`. `POST /api/client-workouts` **replaces** the exercises array, so every
field not in that rebuilt object was deleted.

**Saving any day from the mobile client screen was silently stripping exercise videos, superset
pairings and the client's logged results.** Pre-existing, unrelated to two programs — but extending
that `clean` to the second routine would have spread it, including on saves where the trainer never
opened the second routine at all.

Fixed by spreading (`{ ...e, name: …, instructions: … }`) and widening the type to say what is
actually riding along. The comment on it is explicit about why `...e` is load-bearing.

Also fixed: the editor refused to save a day whose primary block was empty, which is legitimate
when the day carries only a second routine.

### Verified

18 checks replaying the exact payloads both mobile flows now produce: both programs landing in
their own slots, both links recorded, an ordinary hand-edit **not** wiping the second routine, a
rest-day save preserving it, removing the second routine from the editor working, and — for the
strip bug — a title-only edit preserving the exercise video, the superset pairing, the client's
logged results and their per-exercise RPE.

**Not verified visually:** the Expo app cannot be run from here. Typecheck and lint are clean and
the payloads are proven against a real server, but tap through Clientes → cliente → Historial
before relying on it.


---

## 37. The second program had three assignment paths, and only one asked

Reported as "I assigned two programs and still see one — can the trainer not see them?"

**The trainer can see them.** A read of production settled it in one query:

```
days with a second routine : 0
clients with a second link : 0
```

Nothing was hidden; nothing had been written. That assignment predated § 34 — it was the overwrite
the feature exists to prevent.

### But the retry would have failed too

`pushProgramToCalendar` had **three** callers, and § 34 only put the chooser in front of one:

| Path | Had the chooser |
|---|---|
| Client profile → Asignar programa | yes |
| **Programas → Asignar a un cliente** (bulk) | **no — silently overwrote** |
| During new-client creation | n/a, no existing days |

So assigning the second program from the Programas screen still replaced the first, with no
warning, on code that was supposed to have fixed exactly that. Fixing one entry point and calling
the behaviour fixed is the mistake here — the guard belonged on the operation, and instead it went
on one of the buttons that reaches it.

### Why the bulk path could not reuse `chooseProgramSlot`

That function counts overlap from `window._calendarWorkouts`, which only ever holds the ONE client
whose profile is open. A bulk assign targets several clients, none of them open. It therefore asks
the server per client, using the `fields=summary` projection (§ 29) so the check is a count rather
than a download of every exercise:

```js
const r = await apiFetch(`/api/client-workouts/${cid}?from=${from}&to=${to}&fields=summary`);
```

It then asks **once** for the whole batch — "1 cliente ya tienen rutina en esas fechas · 2 días en
total" — rather than once per client.

Also fixed on that path: a second routine no longer overwrites the client's headline `program`
label. They are still on their primary programme; this one is the alternative.

### Verified

Reproduced Angel's exact situation locally — a client on "Comeback" from Oct 12, then the "At Home"
program assigned over the same dates from the **Programas** screen. The dialog fires, choosing the
second routine leaves Comeback intact, both links are recorded, the `program` label stays
"Comeback", and the trainer's calendar renders two cards for the day.


---

## 38. Primary and Secondary, not two equals

Two routines on a day were rendered as peers: same shape, same weight, distinguished only by a
colour the client had no key for. That is the wrong model. One of them is what the client **should**
do; the other is the fallback for the day they cannot.

The vocabulary is now **Principal** and **Secundaria**, used identically in both apps:

| Surface | Before | Now |
|---|---|---|
| Client's workout toggle | two identical buttons, program names only | stacked `PRINCIPAL` / `SECUNDARIA` over the name, gold vs sky, plus a one-line hint |
| Trainer's calendar card | colour only | `N ejercicios · Principal` / `· Secundaria` in the subtitle |
| Day editor | "Añadir alternativa", "opción B" | "Añadir rutina secundaria", and the secondary tab reads in sky |
| Mobile Hoy | two identical buttons | same ranked buttons as the web |
| Mobile Programa / client history | `o <nombre>` | `Secundaria: <nombre>` |

The rank only appears when a day actually has two routines, so every ordinary day is unchanged.
`ELEGIDA` still marks whichever one the client picked — rank is the trainer's intent, `ELEGIDA` is
the client's answer, and both are worth seeing at once.

Secondary is `#7DD3FC` in both apps (`SKY2` on mobile), deliberately the same value so the two
products read as one.

### The trap

`#7DD3FC` is an arbitrary Tailwind value, and arbitrary values only exist in `output.css` if
something in the scanned source already used them. These were new, so all seven rules —
`bg-`, `border-`, `border-/25`, `text-/50`, `text-/70`, `hover:text-`, `focus:border-/60` — were
**missing**, and the secondary buttons would have rendered completely unstyled. `npm run build:css`
is not optional when introducing a colour.

Verified by reading the computed style off the live page rather than trusting the markup:
`rgba(125, 211, 252, 0.7)` on the inactive secondary, `rgb(125, 211, 252)` filled when chosen.

### Verified

Client view: both ranks render, the hint reads, switching fills the secondary sky and clears the
primary. Trainer calendar: `· Principal` and `· Secundaria ELEGIDA` on a two-routine day, no rank
on an ordinary day, rest days untouched, no console errors.


---

## 39. Lightening the app: a second heat audit

§ 20 fixed two always-on canvas loops. Clients were still reporting hot phones, so this is a second
pass — and the first thing to record is what **could not** be established.

### What I could not measure

I tried to measure idle CPU, frame rates and long tasks by instrumenting a phone-sized viewport in
the dev browser pane. **The pane was hidden, so `requestAnimationFrame` never fired**, and every
rAF/canvas figure it produced was meaningless — a hidden tab reports "0 fps" for everything and
looks perfectly clean. Those numbers were discarded. Nothing here is a claim about sustained
thermal behaviour, which needs a real phone: a 10-minute session with the workout open, the rest
timer running and the scanner used once, on the device that is actually getting hot.

What the code audit *can* establish is what runs, how often, and what it costs per run.

### Checked and fine

| | Finding |
|---|---|
| Topographic canvas | removed on phones since § 20 |
| Clock dial | redraws only when its driving values change |
| `setInterval` in the web app | one 60s notification poll |
| `tip-marquee` infinite animation | defined in CSS, rendered nowhere |
| Exercise video | on demand, one iframe at a time, and `card.remove()` on close — destroyed, not hidden |
| Native app | no JS-thread animations, no `Animated.loop`, no always-on timers |

### Changed

**Barcode scanner — the real one.** The native `BarcodeDetector` path called `detect()` on every
animation frame: up to 60 times a second against a 720p camera feed, on a phone already powering
its camera and screen. Now throttled to one attempt per 140ms. Driven against the real loop with a
simulated 60 fps clock: **60/s → 6.7/s (89% fewer)**, a barcode still read 450ms after it appears,
and zero calls after a successful read. (iPhones use the ZXing fallback, which already paced itself
at ~500ms — so this was an Android problem.)

**Live-session video.** Requested 1280×720 with no framerate or bitrate cap. Now 960×540 @ 24fps
(`ideal`, so a device that can't do it falls back rather than failing): ~55% less video to encode
and decode, which is what makes a phone hot on a call. This is a dial, not a fact — 960×540 is
plenty to judge a squat but it is a quality trade, and it is easy to move.

**Always-on blur.** `backdrop-filter` re-blurs everything behind it on every scroll frame. Two
surfaces were permanently on screen: the sticky landing navbar and the fixed bottom bar on the
Equipo screen. Both now blur only at `md:` and up, with a slightly more opaque solid background on
phones. Modals blur only while open and were left alone.

**Native stopwatch.** Set React state every 50ms to show `MM:SS` — 20 renders a second, 19 of them
identical, on a screen clients leave running as a rest timer for a whole workout. Now 200ms.
Deliberately *not* "update only when the second changes": the stopwatch resumes from the stored
`elapsed`, so a stale value would silently lose up to a second on every pause/resume.

**Chart.js pinned to 4.5.1.** The unpinned `/npm/chart.js` URL means "latest", so a future v5
would have landed on every client's phone with no deploy. Pinned to the exact version production
already receives, so nothing about what loads changes.

### Not changed, and why

- **Chart.js is a parser-blocking script in `<head>`**, so every visitor waits for it before first
  paint — including someone only opening the landing page. Making it lazy is the right fix, but it
  has four call sites inside nested functions and a load-order failure would break the Métricas
  charts. It needs checking visually, which I could not do.
- **`app.js` is 1.05 MB unminified** (227 KB gzipped). Parsing it is a one-off CPU spike per load,
  and minifying would roughly halve it. It needs a build step, which changes how Railway deploys.
- **Font Awesome loads its full CSS and webfonts** from a CDN for a few dozen icons.

### Tailwind

The `md:` rules are new combinations, so `output.css` was rebuilt and all five were confirmed
present: `.md:backdrop-blur-md`, `.md:bg-fbs-dark/90`, `.bg-fbs-dark/95`, `.md:bg-[#030303]/90`,
`.bg-[#030303]/95`. As in § 38, `npm run build:css` is not optional when adding a class.


---

## 40. Switching live sessions off

Decision: video calls are off until the app relaunches. Done as a switch, not a deletion — the code,
the schema and every `CallSession` row stay exactly as they were, and turning it back on is one
setting.

```
LIVE_SESSIONS_ENABLED=true     # in Railway, then redeploy
```

### Default OFF, deliberately the opposite of the other flags

Every other flag in `server.js` is `!== 'false'` — on unless disabled — because those features are
cheap and finished. This one is `=== 'true'`: **unset means off.** Three reasons it should not
default on: it needs a paid TURN relay that is not signed up for, it has never carried a real call
(zero `CallSession` rows in production), and the native app cannot take part in one (below). The
deploy itself therefore turns it off with no change in Railway, and the failure mode of forgetting a
variable is "feature absent", not "feature half-working".

### What "off" means, layer by layer

| Layer | Off |
|---|---|
| `/api/me` | `liveSessionsEnabled: false` — the one signal both clients read |
| `/api/rtc/ice` | 404, **before** the cache and the provider call, so no Metered request and no relay credentials are ever issued |
| `/api/calls` | 404 |
| `/rtc` WebSocket | `attachSignaling()` is **not called at all** |
| Web: call button, Sesiones tab | not rendered |
| Web: socket at login | never opened |

The WebSocket line is the one worth understanding. Attaching the signaling server and rejecting
inside it would have worked, but leaving it unattached is stronger: no `upgrade` listener, no
heartbeat interval, no peer registry. Node closes a WebSocket upgrade on a server that is not
listening for one, so `/rtc` is simply not there — a valid, authenticated cookie gets back an
ordinary HTTP response, not a socket.

### The UI fails closed

Hiding a button proves nothing if the page still opens the socket behind it, so both were checked.
The web app sets `window.__liveSessionsEnabled = false` and only flips it when `/api/me` says
`true`; it is asked fresh at every login rather than read from the cached `auth_user` blob, which can
be stale and never held this flag. If that request fails, the flag stays false and no socket opens.
Verified on a live page for both roles: no call button, no Sesiones tab, `isConnected()` false, and
no request to `/rtc`, `/api/rtc/ice` or `/api/calls`.

Re-enabling was verified the same way and restores everything: button, tab, a connected socket, and
a real WebSocket handshake that returns `hello`.

### Two bits of copy that would have been wrong

The trainer-deactivation confirm said the trainer *"No podrá recibir llamadas en vivo"* (§ 33). With
calls off, deactivating changes a label and a filter and nothing else, so on both web and mobile that
sentence now appears only while the flag is on; otherwise it reads "Aparecerá como inactivo".

### The native app has no call UI at all

Worth recording, because "most people will use it on their phones" is the reason to turn it back on
later, and it is currently the reason it could not work there anyway. The Expo app has no WebRTC
library, no call button and no socket to `/rtc`; the only live-session trace in it is the icons for
`live_session_*` notifications. Even with the flag on, a call to a client who is only on the native
app can ring on nobody's screen.

When the app relaunches, enabling this is therefore **two** jobs, not one:

1. `LIVE_SESSIONS_ENABLED=true` + Metered signup + the go-live script.
2. Build the native side: `react-native-webrtc`, the call UI, the signaling client, and the
   permission strings. That requires an EAS development build — Expo Go cannot run native WebRTC
   modules — and is blocked on the same Apple/Google developer accounts as the store launch.

### One loose end

Trainers make one extra `/api/me` request at login now: `revealSuperadminNav()` already fetches it,
and the flag check fetches it again. It is small and I left the two independent rather than share a
module-level cache that could leak one user's flags into the next login on the same page load.


---

## 41. The call screen: three tiles, a trainer-driven exercise, and a native call engine

Everything here is built and **switched off** (§ 40). The design is `docs/DESIGN-GUIDE.md`: the
other person ~50%, you ~30%, the current exercise ~20%; portrait stacks, landscape sits side by
side.

### The one new message

`call:exercise`, trainer-only, relayed by the server to the other participant:

```
{ t:'call:exercise', callId, index, total, name, detail, block, label }
```

- **Trainer-only is enforced by the server**, from the role in the JWT it verified at upgrade
  time — never from the frame. A client sending it gets `NOT_TRAINER`; a stranger gets
  `FORBIDDEN`.
- **Validated and rebuilt field by field.** `index`/`total` must be integers and mutually
  coherent (`total 0` ⇔ `index -1`); `block` must be `main`/`alternative`; `name` ≤120,
  `detail` ≤600, `label` ≤80. Unknown keys are dropped and `from` is the verified sender, not
  what the frame claims. This crosses from one user's browser into another's DOM.
- **Remembered per call** (`exerciseState`, cleaned in `finishCall`, the single terminal
  transition) and **replayed to a participant whose socket reconnects**. Without that, a client
  whose connection blinks mid-call would stare at an empty tile until the trainer next tapped.
  The sender is never sent its own frame back.

Why a server message rather than a WebRTC data channel: the server can enforce who may send it
and cap what it carries; a data channel is peer-to-peer and the server sees nothing.

### Which routine, and why the trainer's screen decides what the client sees

The trainer's page reads the client's workout for today and picks the routine by **the rule the
client's own Hoy screen uses**: the second routine if it exists *and* the client chose it,
otherwise the main one. It then sends exactly what to display. The client never re-derives it, so
the two screens cannot disagree even if the trainer edits the routine or the client switches
mid-call.

The workout is re-read on **every tap**, so a mid-call switch is picked up. When the routine has
changed, the next tap restarts at the **first** exercise of the new one — "exercise 3" of the gym
routine and of the home one are unrelated, so carrying the position over landed somewhere
arbitrary. (That was found by testing it, not by reading the code.)

The tile shows the exercise's `instructions` — the text written under its name — verbatim, with
line breaks kept.

### Web

`public/live-session.js`: a CSS grid in an injected `<style>` (plain CSS, deliberately not
Tailwind — the call overlay is built from a JS string and anything Tailwind has not already seen
is purged, the trap from § 38; nothing here depends on a CSS rebuild). Landscape is
`exercise|remote / self|remote` with rows `2fr 3fr`; portrait is `remote remote / self exercise`
with columns `3fr 2fr`. Your own preview is mirrored; what the other person receives is not. No
`backdrop-filter` anywhere in it (§ 39).

Verified with a **real call between two browser sessions** (trainer on `localhost`, client on
`127.0.0.1` — different hosts, so separate logins; a canvas stream standing in for the camera).
Measured shares in a real browser, both orientations; trainer tap → client tile; routine switch;
socket drop and reconnect; minimise and expand; hang-up teardown; the empty state.

**A bug this surfaced, in code that was already committed:** expanding the call from minimised
re-attached only *your own* video. Minimise removes the overlay, taking the remote `<video>` with
it, and `ontrack` does not fire again, so the other person's picture was gone after expanding.
Fixed with one `attachRemoteStream()` call.

### The phone

Files: `lib/live/protocol.ts` (pure), `lib/live/session.ts` (the engine), `lib/live/webrtc.ts`
(lazy loader), `lib/live/context.ts` + `LiveProvider.tsx` (React glue), `components/live/*`
(screens), the button in `cliente/[id].tsx`.

**The engine is a port of the web client, keeping every one of its fixes** — the ICE candidate
queue, caller-only offers (no glare), the 5s grace on `disconnected`, the stall watchdog,
`finish()` claiming the transition before any I/O, ignoring frames about a different call. The
platform (WebRTC, WebSocket, `fetch`) is **injected**, which is what makes it testable: the
engine runs in plain Node.

**Tests** — what they prove and what they cannot:

| | |
|---|---|
| `scripts/test-live-protocol.ts` (mobile) | 69 checks: layout shares, geometry, safe-area, routine selection, frame parsing |
| `scripts/test-native-call-engine.ts` (web repo) | 66 checks: two engines against the **real server**, fake peer connection |

The second covers a full call (roles from the server, ring, accept, connect, no early-ICE, one
offer and one answer, no callee offer), the exercise tile through every scenario above, a
dropped-and-reconnected socket with replay, a callee ICE failure not restarting, a caller failure
restarting once, `disconnected` waited out versus persisting, the stall watchdog, giving up after
exactly 3 restarts, hang-up teardown (every track stopped *and* `release()`d, every connection
closed, exactly one `call:end`), decline, cancel-while-ringing, camera denied on start and on
accept, and a day with no workout.

The fake peer connection is deliberately strict — it throws on an ICE candidate that arrives
before the remote description — so the queue is exercised rather than assumed. Its only liberty
was one I had to fix in the harness: a real browser reports `failed` *again* after a failed ICE
restart, which is what drives the next attempt; mine did not, and it looked like an engine bug
until I checked.

**The layout is pinned to the web.** `computeLayout()` on a 375×812 screen gives 45.6 / 26.6 /
17.7 % of the screen and tiles 207px and 138px wide — the exact numbers the browser measured.

### Expo Go safety

`react-native-webrtc` throws at **import** time when its native half is missing, and Expo Go
(what the app is tested in) does not have it. A top-level import would crash every launch for
every user. It is `require`d lazily inside `loadWebrtc()` behind try/catch, and only when the
server's flag says live sessions exist. Verified: the app bundles with Metro (Hermes bytecode),
the library is in the bundle, and `loadWebrtc()` returns `null` rather than throwing when it
cannot load.

### Dependencies and config

`react-native-webrtc@124.0.8`, `@config-plugins/react-native-webrtc@13.0.0` (the line that targets
Expo 54 — the latest, 15.x, needs Expo 56 and this app is deliberately pinned), `expo-keep-awake`
(screen stays on in a call; SDK 54 docs checked). `app.json` gained the plugin with Spanish
camera/microphone wording; the plugin writes the iOS strings at `prebuild` and adds the Android
camera, microphone and audio permissions. `expo config` for Expo Go still evaluates cleanly.

### What is NOT proven — the first-device checklist

Nothing below can be tested without a development build and a phone. In rough order of how likely
each is to bite:

1. **Cookie auth on the socket.** The engine opens `wss://…/rtc` with `new WebSocket(url)` and
   relies on React Native sending the login cookie from the same native store `fetch` uses. I
   believe it does on both platforms; I cannot prove it. If `/rtc` rejects the upgrade, the
   fix is a short-lived signed ticket from an authenticated endpoint, accepted on the upgrade.
2. **Audio route.** WebRTC on iOS defaults to the earpiece. A coaching call is propped on a
   floor, so speaker output is needed; that is probably `react-native-incall-manager`, another
   native module.
3. **`react-native-webrtc` 124 under the New Architecture** (`newArchEnabled` is on). It runs
   through RN's interop layer; I cannot confirm it for RN 0.81.
4. **Ringing is vibration-only, and only while the app is open.** There is no ringtone asset and
   no push/CallKit — a call to a closed app rings nowhere. Push is already on the pending list.
5. ~~**Landscape is unreachable on phones.**~~ **Decided 2026-10-31: the call screen rotates, nothing
   else does.** A call is the one screen that is better in landscape — two people side by side rather
   than stacked, which is what the web already does and what `computeLayout()` already produces. Every
   other screen is a form or a list and gains nothing.

   iOS only offers the orientations in Info.plist, so `app.json` is now `orientation: "default"`. That
   alone would free every screen, so the policy moved to runtime in **two** places rather than into
   every screen: `app/_layout.tsx` locks portrait once at startup, and `CallScreen` lifts it on mount
   and restores it on unmount. The whole policy is `lib/live/orientation.ts`, which wraps every call —
   a build without `expo-screen-orientation`, or a platform that refuses, must not take the app down
   over a rotation preference.

   Verified with `expo config --type introspect`: `UISupportedInterfaceOrientations` now lists all
   four on both iPhone and iPad, and Android's manifest leaves it unset so the runtime lock applies.
   **Not verified on a device** — nothing in the call screen has been.
6. **A development build** needs `expo-dev-client`, which is **not installed** (`eas.json` already
   has the profile). Installing it makes `expo start` default to the dev client instead of Expo Go,
   which changes how the app is tested today — so it was left alone.
7. **A restart that never gets an answer.** `restarting` is cleared only when an answer arrives.
   If the callee's socket is up but they never answer the restart offer, the caller sits in
   "reconnecting" until someone hangs up. Present in the web client too; not fixed in either.
8. **No network-change listener** on the phone (the web has `online`/`offline`). Recovery relies on
   ICE state alone.
9. **The "which day" is the device's local date**, on both sides. Fine in one timezone; a trainer
   and client either side of midnight would read different days.

Also not built: flipping between front and back camera.


---

## 42. Deactivated clients: they can sign in, but only to pay

Decision (Angel, 2026-10-11): deactivating a client must **not** block login. A client who is behind
on payment has to be able to reach the payments view and pay; locking the door would make the lock
permanent. Instead, a deactivated client sees one page — *"Please contact your trainer to regain
access to the platform"* — with their invoices, the trainer's payment handles, a WhatsApp button
and an email link.

Before this, `isActive` gated nothing for clients (§ 33): the "Inactivo" badge was a label.

### The rule lives in one place: `authenticateToken`

`middleware/auth.js`. After the JWT verifies, if the role is `client` the middleware asks "is this
account deactivated?" and, if so, answers **403 `{ code: 'ACCOUNT_INACTIVE' }`** to every request
except an exact allow-list:

```
GET /api/me              who am I — also how the UI learns it is locked
GET /api/payments/mine   my invoices
```

(Logout is not behind auth, so it always works.) Putting it in the middleware instead of on routes
means it **fails closed**: a route added next year is closed to deactivated clients by default,
rather than open until someone remembers to guard it. The allow-list is matched on method + exact
path, so `/api/me/active`, `/api/me/x` and `/api/payments/mine/x` are not covered by `/api/me` /
`/api/payments/mine`; the query string is ignored (`/api/me?x=1` is `/api/me`).

- **Only clients are gated.** A deactivated *trainer* still passes (the superadmin toggle in § 33
  is unchanged: badge + no live calls). Gating trainers would also need a story for their clients.
- **`isActive === false` is "inactive".** Accounts that predate the field have it `undefined` and
  count as active — a `!isActive` check would have locked out every legacy client.
- **A 15-second cache.** Without it every client request would cost a second database read. With
  it, a burst costs one. `PUT /api/clients/:id` clears the entry when `isActive` is in the body, so
  deactivating and *re*activating both take effect immediately for changes made through the app.
  A change made directly in the database (not through the API) can take up to 15 s to be noticed.
- **Fails closed on a database error** (503), because failing open would hand a possibly-deactivated
  account the whole API. Every handler needs the database anyway.
- **`req.user` is the token, not the database.** `isActive` is deliberately NOT in the JWT: a
  deactivation would otherwise not bite until the 7-day token expired.

### What `/api/me` returns for a locked client

Because `/api/me` is one of the two routes still open, everything the page needs rides on it:

```
accountInactive: true
contact:    { whatsapp: '17875010725', email: 'suarezangel.se@gmail.com' }
payHandles: { athMovil, athMovilPhone, venmo, paypal }      // the client's TRAINER's handles
```

`contact` comes from `CONTACT_WHATSAPP` / `CONTACT_EMAIL` (env, optional). The defaults are the
number the dashboards already link to and the professional address. For an active client none of
these fields exist. The login response also gained `isActive`.

### The page

- **Web:** `public/account-inactive.js`, loaded before `app.js`. A full-screen overlay on
  `document.body`, so no navigation removes it. Two ways in: (1) at sign-in the router asks
  `/api/me` and calls `AccountInactive.show()` *instead of* loading the dashboard; (2) a small
  `window.fetch` wrapper raises it when **any** request comes back 403 `ACCOUNT_INACTIVE` — so a
  client deactivated while the app is open gets the page on their next click, with no call site
  needing to know. Spanish by default, English if the visitor's language is English (same
  `fbs_lang` keys as the landing page).
- **App:** `components/InactiveAccount.tsx`. `app/_layout.tsx` renders it **instead of** the
  navigator when `user.accountInactive` is true. `lib/api.ts#onAccountInactive` is the
  mobile equivalent of the fetch wrapper: `AuthProvider` subscribes, and on a refused request it
  re-reads `/api/me`, which flips the root. The live-call engine is not created for a locked user.
- Payment links are only rendered if they are `https://`; everything from the server is escaped
  (web) or rendered as plain `Text` (app) — a stored invoice label of `<b>…` shows literally.
- "Ya me reactivaron / I've been reactivated" re-reads `/api/me` and returns to the app if the
  trainer has switched the account back on.

### Tests

`scripts/test-inactive-gate.mjs` — **39 checks** against an isolated server and database (the
header says how; it refuses to run unless the database name looks like a test one). It covers:
nothing blocked while active; the same requests 403 the instant a trainer deactivates (which also
proves the cache is cleared on the flip); the allow-list is exact; `/api/me` extras and no leaked
secrets; the trainer's handles; invoices incl. pay link; logout; other clients, legacy clients with
no `isActive`, trainers and deactivated trainers untouched; reactivation immediate; garbage/missing
token still 401. Mobile: `scripts/test-inactive-hook.ts` — 8 checks of the detection hook.

Also verified in a real browser with a deactivated test client: the page after sign-in, the
payments panel (overdue invoice has "Pagar", paid one does not, a `<b>` in a label is shown
literally), the WhatsApp/email links, English, phone width, reactivation from the page, and
deactivation **mid-session** (a click after the cache expired raised the page).

### Known gaps

1. **The app screen has never been run on a phone** — typechecked, linted and bundled by Metro, and
   the detection hook is unit-tested, but the screen itself has not been seen on a device.
2. **The live-call WebSocket does not check it.** `signaling.js` verifies the JWT itself, so a
   deactivated client's socket could still connect when live sessions are on. Calls *to* them are
   already refused (`TARGET_INACTIVE`); calls *from* them are not. Live sessions are off, so
   dormant — fix before switching them on.
3. **Web sign-in still prefetches** the library/programs/groups for a deactivated client; those
   get 403 and log red lines in the console for a moment before the page covers them. Harmless.
4. **Stripe pay links only exist on Stripe-created invoices.** A manual invoice has no link; the
   client sees the trainer's ATH Móvil / Venmo / PayPal handles (if set in Ajustes) and the
   WhatsApp button instead.
5. **Mobile "Pagos" screen** (`app/(app)/pagos.tsx`) is unchanged and still has no pay buttons; the
   inactive page is the only place invoices carry a pay link.


---

## 43. A food remembers what its numbers are FOR

**The report.** A client logged "1 Medalla Light de 10 oz", then added it again: the app reset the
amount to 3.5 oz while the numbers stayed the 10 oz numbers, and typing 10 oz scaled them up a
*second* time, "altering the macros". He asked for: write the amount, let the app work out the macros.

### Root cause (found by reading the code, then confirmed in a browser)

The app had two incompatible ideas of what a food's numbers mean:

| Where the food came from | What the numbers were treated as |
|---|---|
| Database / internet search | **per 100 g** (correct — that is what those sources give) |
| Something already logged: Usados recientemente, Manual suggestions, "Populares", the community library, a saved personal food | **also per 100 g** — but they are the numbers for *whatever amount was eaten* |

A logged food stored name + macros and **nothing about the amount**. Picking it again reset the
amount to 100 g (= 3.5 oz) and scaled from there. The community library (`FoodLibrary`) had the same
hole, and `/api/food-search` served library foods as `cal100`, so other people were affected too.
The web's "Guardar a Mis alimentos" hard-coded `100 g` for every food it saved. The Manual tab went
the other way: it ignored the amount completely (it was only pasted into the name).

### The model

Every food carries **the amount its numbers are for** (`servingAmount` + `servingUnit`: "99 cal FOR
10 oz"). A different amount scales the numbers in proportion:

- `public/food-scale.js` (web) and `FitBySuarez-mobile/lib/foodScale.ts` (app): the same logic, tested
  against the **same** cases (`scripts/food-scale-cases.json`) — they cannot drift apart unnoticed.
- Units convert only inside one kind: **mass** (g, oz, lb, kg), **volume** (ml, fl oz, cup, l, tbsp, tsp),
  or the **same counted word** (huevo = huevos). Anything else — oz to ml, g to huevos — is *not
  convertible* and the screen says so; it never guesses.
- **`oz` is mass.** Fluid ounces must be written `fl oz`. A beer typed as "10 oz" scales against other
  `oz`/`g`, not against `ml`.
- **Calories are scaled on their own and never recomputed from protein/carbs/fat** — a beer's calories
  are mostly alcohol, which appears in none of the three.
- **Always scale from the stored base, never from a previous result**, so a long series of edits can't
  drift: returning to the base amount returns the base numbers exactly.
- An unknown amount is the generic **1 porción** (numbers used as they are; 2 porciones doubles them).
  That is never *wrong* — just less specific than a real amount.

### What each screen does now

- **Picking a logged / library / saved food** shows the amount it was logged with ("10 oz", 99 cal);
  typing 5 → 50 cal, 20 → 198, back to 10 → exactly 99. (Web: a footer box with amount + free-text unit;
  app: the form's amount boxes.)
- **Manual entry** has Cantidad + Unidad *and* macros "for that amount". Change the amount and the
  macros scale; **type a macro and that number becomes the new base**. The amount scales live; the
  **unit acts only when committed** (leaving the box): typing "oz" passes through "o", a different unit.
  Changing to a different *kind* of unit is read as restating ("these macros are for 4 huevos") and a
  hint says so. If no unit has been typed yet, nothing can be scaled from, so the box just follows.
- **Database search** is unchanged (it already had a quantity + unit picker). On the app, a database
  result now starts at 100 g and any amount scales — before, the per-100 g numbers were dumped into the
  form with no amount at all.
- **Community-library results** start from *their* amount. They also no longer arrive as `cal100`.
- **Edit-food** (web) gained Cantidad/Unidad with the same scaling. **Editing a saved personal food**
  can now change its unit (it was fixed).
- **Names are kept clean**: the entry stores "Medalla Light" and, separately, "10 oz" — it used to glue
  them into the name ("10 oz Medalla Light"), which is why the app could not tell what the numbers were
  for. The meal row shows the amount next to the numbers (the app gained that line too).

### Server

- `FoodLibrary` gained `servingAmount` / `servingUnit` (0 / '' = unknown — every entry saved before
  today, and any saved by an older app). `POST /api/food-library` validates both (positive, ≤ 100,000,
  unit ≤ 30 chars, **both or neither**) and **always writes them, even when absent**: that call replaces
  the macros, and macros from an older app must not keep the previous writer's amount.
- `GET /api/food-library` returns them. `/api/food-search` maps a library food: if its amount is a
  **mass**, it is converted to a true per-100 g (so older apps that only read `cal100` are *also* fixed);
  otherwise it ships the absolute numbers with `baseAmount`/`baseUnit` and `cal100` stays the raw number
  — exactly what older apps always did.
- A personal food submitted to the community now carries its serving.
- `servingAmount`/`servingUnit` on logged foods needed no schema change (`meals` is `Mixed`).

### Existing data

Nothing is migrated. Old library rows and old logged foods have no amount, so they behave as "1 porción"
**unless the name starts with a recognised amount** ("10 oz Medalla Light" is read as 10 oz of
"Medalla Light"; "5 huevos" is deliberately *not* guessed). The community library heals itself: each
new log of a food writes its amount, and the newest writer wins (as its macros already did).
Saved personal foods with serving **100 g** are treated as unknown, because the old edit screen saved
*every* food as 100 g — that pair cannot be told apart from "never set".

### Tests

| | |
|---|---|
| `node scripts/test-food-scale.mjs` | 49 — the web helper against the shared cases, plus properties (monotone, round-trip, no drift) |
| `npx -y tsx scripts/test-food-scale.ts` (mobile) | 66 — the app helper against the **same cases**, plus the form's step-by-step logic replaying the scenarios below |
| `scripts/test-food-serving.mjs` | 23 — isolated server: library serving stored / returned / validated / cleared by an older writer, search normalisation, personal→community, logged foods keep the serving |

Verified in a real browser with a test client (the reported case end to end): pick "Medalla Light" →
**10 oz, 99 cal** (not 3.5 oz); 5 → 50; 10 → 99 exactly; 20 → 198; unit g → scales; unit huevos →
"No sé convertir oz a huevos" and the add button disables; add 7 oz → stored `servingAmount:7,
servingUnit:'oz'` and written to the library; Manual: amount-first and macros-first flows, restating,
suggestion restores the amount; a 12 oz community beer → 6 oz = 75 cal; a normal database result still
uses the old picker (200 g → 330 cal); edit-food rescales.

### Known gaps

1. **The app screens have never been run on a phone.** The logic is unit-tested (66 checks, replaying the
   browser scenarios) and the app bundles; the form itself has not been seen on a device.
2. **(Built in § 44.) No automatic lookup.** The client still typed the macros once (or finds the food in search /
   history / the label scanner / "Describir"). Typing only "Medalla Light 10 oz" and having the app find
   the numbers is the next step. Not Google itself (no usable search API for this) but: the existing
   database/internet search, the AI "Describir" tab, and optionally the Claude API's server-side web-search
   tool (`web_search_*`, with `allowed_domains` and `max_uses`; billed per search on top of tokens, so it
   needs a usage cap like the other AI features — confirm current pricing and the model's tool version
   before building).
3. **Old data is "1 porción"** until it is logged again (above).
4. **Volume vs weight** is not bridged: oz ↔ ml needs the food's density, which we do not have.
5. **Trainers' views are unaffected** (they read day totals, not food names), but a manual entry's name
   no longer contains its amount; the amount is the separate field shown on the client's own screens.


---

## 44. "Calcular macros": type a food and an amount, get the numbers

**The ask.** "Let the user write the amounts and let the app look up or calculate the numbers." Built on
top of § 43: the client types the food, the amount and the unit, presses **Calcular macros**, and the macro
boxes fill in for that amount. They are a **pre-fill for the client to check and edit — never saved on their
own.** Web: Manual tab. App: the manual form. Both call `POST /api/food-lookup`.

### The rule that keeps it trustworthy

**Macros only ever come from a food database. Never from a model.** The AI is used for at most two narrow
jobs, and only when the databases cannot answer: (1) *"how many grams is 2 huevos / 1 taza?"* and (2) *"what
is the closest generic food to this brand?"*. It never sees or produces calories or macros.

### How a lookup runs (`server.js`, "Calcular macros" section)

1. **Candidates**, best source first: curated local DB → community library → USDA FoodData Central → Open
   Food Facts. A candidate is accepted only if **every word of the typed name appears in it** ("Medalla
   Light" never matches "Papa John's"); the best name match comes first inside each source.
2. **The amount** is turned into macros by arithmetic:
   - **mass** (g, oz, lb, kg): exact;
   - **liquid measures** (ml, l, fl oz): 1 ml ≈ 1 g (water), flagged *estimado*;
   - **kitchen measures and counted units** (cup, tbsp, "2 huevos", "1 porción"): the food's own known unit
     weight if the database has a real one; otherwise **one AI call that returns only a weight in grams**
     (flagged *estimado*, and the macros still come from the database); otherwise refused with "pon la
     cantidad en gramos u onzas".
   - **library foods** scale from the amount they were logged with (§ 43); a counted-base food can't be
     converted to grams and says so.
3. **Nothing found under that name** → one AI call asks for the **closest generic food** ("Medalla Light" →
   "cerveza light" / "light beer"), that is looked up instead, and the result is labelled an approximation:
   *"No encontré «Medalla Light»; usé «cerveza light» (genérico) como aproximación."* Spanish and English
   names are both tried, because USDA is English; results are re-ordered by source trust afterwards.
4. The response has the best match, its source and any note, and up to 4 **alternatives** the client can tap.

### Why a cup is not 240 g (a bug caught while testing)

The first version treated every volume as water. 1 cup of cooked rice came back as 308 cal — about 50% too
many, because a cup of rice weighs ~150 g, not 240 g. Only ml / l / fl oz use water density now; cups and
spoons go through the weight path above (the AI said 150 g → 195 cal).

### Honest limits (verified, not assumed)

- **"Medalla Light" is in no database.** Open Food Facts has "Cerveza · Medalla" with no calories; USDA has no
  Medalla at all. So the lookup cannot find the client's exact beer — it finds generic light beer:
  **82 cal for 10 oz** (USDA "Beer, light"). That is a *reasonable approximation, labelled as one*, not the
  brand's real number. The precise path for a local brand is the **label scanner** (photo of the Nutrition
  Facts), or typing the number once — after which the community library remembers it with its amount (§ 43).
- Open Food Facts is crowd-sourced and sometimes wrong (one "Light Beer" entry said 269 cal for 10 oz); that
  is why USDA and the community library are ranked above it.
- A third step — the Claude API's **web-search tool** — now runs for exactly this case. See § 49.

### Cost and abuse controls

- Lookups are rate-limited **per signed-in user** (default 20/min, `FOOD_LOOKUP_RATE_PER_MIN`).
- The AI is only reached when needed, **once per lookup per job**, behind its own **daily cap per client**
  (`FOOD_LOOKUP_AI_DAILY_LIMIT`, default 30) **and the shared global monthly cap** (`MEAL_MONTHLY_LIMIT`).
  It uses Haiku with a tiny prompt (about 200 output tokens), a fraction of a cent per call.
- `FOOD_LOOKUP_ENABLED=false` switches the endpoint off (the button then shows "no está disponible por ahora").
- Input is validated: name 2–120 chars, amount > 0 and ≤ 100,000, unit ≤ 30 chars, strings only. Nothing the
  user types is placed in a URL except as an encoded search term.

### A bug this fixed elsewhere

`resolveIngredientMacros()` — used by the "Describir" parser and the meal recommender — read a community
library food's numbers as **per 100 g**, the same § 43 mislabel. A food logged as "10 oz" inflated any gram
calculation built on it. It now uses a library food only when its amount is a mass (converted to a true per
100 g) and skips the rest, falling through to USDA.

### Tests

| | |
|---|---|
| `scripts/test-food-lookup.mjs` | **35** checks against an isolated server **with the AI off**: mass maths (g, oz, case/spelling), liquid vs kitchen measures, a unit with a real weight, an unweighable amount refused rather than guessed, library foods (mass / counted / unknown base), strict name matching, gibberish, response shape, input validation (9 cases + an object-as-name injection), 401 without login, rate limiting |
| the AI paths | **verified live, not in the automated tests** (they would spend money and not be deterministic): "Medalla Light 10 oz" → generic light beer, 82 cal, labelled; "1 taza arroz blanco cocido" → AI weight 150 g → 195 cal; gibberish → not found. About six Haiku calls in total. |

The test **refuses to run if the server's AI is on** (it reads `foodNlpEnabled` from `/api/me`). That guard
exists because a mistyped environment variable (zsh does not word-split unquoted variables) left the AI on in
two runs while this was being built and made a few real calls.

Browser-verified on the web: empty form → "Escribe primero el nombre"; Medalla Light 10 oz → 82 cal, the
generic-approximation note and 4 alternatives; changing the amount to 5 oz → 41 cal (it scales from the
looked-up base), back to 10 oz → 82.

### Known gaps

1. **The app's button has never been run on a phone.** Typechecked, linted and bundled; the endpoint it calls
   is tested with the same JSON shape.
2. **No test for the AI paths in CI** (above) — if a model or schema changes, re-check by hand.
3. **A brand without a generic equivalent, or one the AI cannot name, is "not found"** and the client types it.
4. **`oz` is mass** (§ 43), so a beer typed "10 oz" is weighed as 283 g; 10 *fluid* oz is 296 g, a 4% difference.
5. Nutritionix (used by `/api/food-search` when keys exist) is not consulted by the lookup.


---

## 45. Client screen: invite button, double-click guard (recovered from an old worktree)

While cleaning up some leftover worktree folders, one of them
(`youthful-hodgkin-9fb1a9`) held **uncommitted work from 23 April** that existed nowhere else: four small
fixes to the add / edit client modal, written against the April code. `app.js` has changed a lot since, so the
file was not copied back; the four changes were **re-applied by hand to the current code** and tested.

1. **"Guardar cliente" cannot be double-clicked.** Saving is a network round trip and the button stayed live
   throughout it, so a second click posted the same client twice. The old `handleSaveClient` body is now
   `saveClientCore`, wrapped by a `handleSaveClient` that locks the button ("Guardando…") for the whole save and
   unlocks it on **every** outcome — success, failed validation, server error, dropped connection. (The
   success path resets the label itself; only a label still showing the spinner is put back.)
   Verified: two calls in the same tick created exactly **one** client.
2. **The footer invite control reflects the account.** Editing a client who has never logged in shows
   **"Reenviar invitación"** (enabled); one who has shows **"Cuenta activa"** (greyed, disabled). Creating shows
   "Enviar invitación", as before.
3. **The invite button does something.** It had no click handler at all. Editing: it re-sends the invite
   (`resendClientInvite`) and shows the activation link. Creating: it says the invite goes out automatically on
   save (or how to turn it on).
4. **After loading a program for a NEW client, the invite result is shown too** (the "Solo guardar" path already
   did), so the trainer sees the activation link.

### What the old version missed

Toggling the invite switch re-enabled the button, which for an already-active account would have un-greyed
"Cuenta activa". The toggle handler now leaves an active account's button alone (`data-account-active`).

### Verified (real browser, isolated database, email sending switched off)

New client: button reads "Enviar invitación", clicking shows the "se enviará automáticamente" notice; empty
save → button unlocks; double save → one client; edit pending → "Reenviar invitación", clicking opens the
invite modal ("Invitación generada … comparte el enlace"); edit active → "Cuenta activa", disabled, and the
toggle cannot re-enable it; new client with a program → load workouts → the invite-result modal appears.

### Known gaps

- Web only: the app has its own client screen, and none of this was ported there (it never had the April
  version either).
- The invite switch still moves on an already-active client's edit screen; it has no effect there (invites are
  only sent when creating), it just no longer changes the button.


---

## 46. The exercise autocomplete could not be scrolled

**The report.** In the routine editor, typing part of an exercise name shows the suggestion list, but
the list is cut off and **the rest of it cannot be reached** — no scrollbar, no wheel scrolling.

### Cause: a duplicated CSS rule that won the cascade

The autocomplete is a single element (`_exAcPortal`) attached to `<body>`, shared by three screens: the
routine builder's exercise rows, the warmup/cooldown item rows, and the calendar day editor. It is styled
globally in `app.js` → `injectGlobalStyles()` (`#dynamic-styles`), which sets `max-height: 220px` **and**
`overflow-y: auto`.

`public/programas_content.html` defined `.autocomplete-list` **a second time**, with `overflow: hidden`.
That fragment is injected into the DOM when the Programas section loads — *after* `#dynamic-styles` — so at
equal specificity the later rule won. The JS still clamped the height, so the list was cut off at its max
height and the overflow was clipped with no scroll container.

Measured before the fix, with 8 suggestions: `overflow-y: hidden`, `clientHeight` 78, `scrollHeight` 323 —
**245px of the list unreachable**. After: `overflow-y: auto`, scrolls to the last item.

The duplicate was dead weight as well as harmful: its `.autocomplete-item` had no `display: flex` (the rows
rely on it) and it styled `<strong>`, while the one row builder every call site uses emits `<mark>`.

### The fix

- The duplicate block is **removed** from `programas_content.html`, with a comment saying why it must not
  come back. The global block is now the only definition.
- `overflow-x: hidden` is pinned explicitly on the global rule: setting only `overflow-y` makes the browser
  compute `overflow-x` as `auto`, which can add a horizontal scrollbar under a long exercise name.

**Rule of thumb this encodes:** the autocomplete is a body-level portal shared by several sections, so it
must never be restyled inside a section fragment. A fragment's `<style>` applies document-wide once loaded,
and loads last.

### Verified in a real browser

With 10 "Stretch" exercises seeded: the cooldown input's list shows 8 suggestions, `overflow-y: auto`,
`overflow-x: hidden`, and a **real wheel scroll** reaches the last item. The exercise-row autocomplete in the
same modal behaves identically. Styling is intact — background, 1px border, 10px radius, flex rows, and the
typed fragment highlighted via `<mark>`.

### Found while testing: the "Editar" button in the day preview (fixed, § 48)


---

## 47. A client was locked out of his own breakfast

**The report (2026-10-18).** A client wrote tomorrow's lunch and then could not add his breakfast —
"either it's locked, or the one he wrote got overwritten".

Nothing was overwritten and nothing was locked. **The breakfast row stopped existing.**

### What actually happened

The server only stores meal groups that contain food — an empty "Desayuno" is not data, so it is never
written. The client screen, however, adopted the server's array *wholesale* after every add:

```js
mealsData = saved.meals;   // the day is now ONLY what the server stores
```

So on a fresh day:

| Step | Rows on screen |
|---|---|
| Open tomorrow | Desayuno · Merienda AM · Almuerzo |
| Add lunch | **Almuerzo** — and nothing else |

Breakfast had no row to add food to. Worse, the way out was booby-trapped: "Añadir comida" named the new
row by **row count** (`mealNames[mealsData.length]`), so on a day whose only row was "Almuerzo" the first
click produced "Merienda AM" and the second produced a **second "Almuerzo"**. Breakfast was never offered.

Reproduced end to end before touching anything, and the row counts above are the measured result.

### The model now: slots are independent, food is not

A meal slot is **a place to put food**, not data. Food is data. The two are kept apart:

- **The server owns the food.** Its stored groups are the authority — that is what stops one device's
  save erasing another's, and it is unchanged.
- **The client owns the slots.** `mergeMealRows()` rebuilds the day's rows on every adopt: the stored
  groups supply the food, the standard slots are always present to add to, any row the client added is
  kept, and anything custom survives. Rows come out in the natural order of the day, with custom ones last.
- **Only the totals combine them.** Each row's numbers are its own; the rings and bars sum across.

It is used in all four places the day used to be replaced: after an add, on a 409 (another device wrote
first), on load, and on an untouched day. Loading a *different* date passes `keepCurrentRows: false`, or
yesterday's rows would follow the client around.

**"Añadir comida" now asks** which meal to add, listing the ones the day does not have yet, plus "Otra
comida". No more guessing by row count, and no more duplicate "Almuerzo".

**Deleting** a standard meal clears its food and leaves the empty slot, so that meal can be logged again;
a custom row is removed outright. An empty row is never saved — it becomes real on the server when the
first food arrives, which is exactly what the append route already did.

### A bug introduced while fixing it, and caught by re-testing

The first version of `mergeMealRows()` concatenated the food of any duplicate name. Adding food pushes it
into the local row optimistically **and** the server returns it, so the same meal was counted twice: lunch
read **1200 cal instead of 600**. Now the server's groups go in first and are never modified by a later
pass; local rows contribute a **name only** when the server has no group under it. Duplicate names *within*
the server's own array are still folded together, because older clients could create a second "Almuerzo"
and that food must not vanish.

### Verified in a real browser

Fresh future day → three slots. Add lunch → **600 cal, and Desayuno is still there**. Add breakfast → 300,
lunch still 600, protein total 20. Stored: two independent groups, totals 900, **no empty groups written**.
Reload → both meals and the empty slot come back. The chooser offers exactly Merienda PM / Cena / Snack /
Otra comida. Add Cena → lands in the right position, 500 cal, independent. Delete Desayuno → its food goes,
the slot stays, stored totals drop to 1100. No script errors.

### Not affected

**The phone app never had this bug.** Its add dialog always lists every meal as a chip, so a client can
pick "Desayuno" whether or not the day already has one; there is no per-row button that can disappear.

### The two apps now offer the same meals

They disagreed: the web had **Merienda AM** / **Merienda PM**, the app a single **Merienda**, so a client
using both ended up with separate groups for one meal. The app was brought up to the web's list rather than
the other way round — two snack slots is the more useful model for a coach reading the day, and it was the
web that already had it. `MEALS` (mobile `nutricion.tsx`) now mirrors `mealNames` exactly.

Meals already logged as plain "Merienda" are untouched and still display on both sides: the web keeps a name
it does not recognise as a custom row (§ 47), the app renders whatever the day holds, and a saved combo is
sent back to its own slot whatever it is called.


---

## 48. "Editar" in the day preview opened nothing — and would have edited the wrong week

Found while testing § 46. Clicking **Editar** in the program day-preview modal closed the preview and
opened nothing at all.

### Two faults, one line

The button was an inline `onclick`:

```js
onclick="document.getElementById('program-day-view-modal').remove();
         currentEditingWeekIndex=${weekIndex}; currentEditingDay=${dayNum};
         openExerciseBuilder(${dayNum});"
```

**Inline handlers run in global scope.** Everything it needs lives inside this file's closure, so:

1. `openExerciseBuilder` is a closure `const` and is not on `window` → `ReferenceError:
   openExerciseBuilder is not defined`. The preview had already been removed by then, so the modal
   vanished and nothing replaced it.
2. The two assignments did **not** set the closure's `currentEditingWeekIndex` / `currentEditingDay`.
   With no declaration they created *new globals* of the same name, leaving the real ones at whatever
   they were. So simply putting the function on `window` would have opened — and then **saved** — the
   wrong week: the editor writes to `prog.weeks[currentEditingWeekIndex].days[currentEditingDay]`.

That second fault is the dangerous one. It would have silently overwritten another week's routine, which
is why the fix is a handler and not a one-line export.

### The fix

The button now carries `class="day-view-edit-btn"` with `data-week` / `data-day`, and is handled by the
delegated click handler **inside the closure** — the same pattern the working `action-add` path uses. The
week comes from the button because the preview modal is detached from the `.week-block` elements the other
path measures against.

### Verified in a real browser, on a two-week program

Week 2 / Day 1 → preview reads "SEMANA 2 · DÍA 1", the button carries `week="1" day="1"`, the editor opens
on **S2D1 Espalda** with its exercise. Renaming and saving wrote to **week 2 day 1 only** — week 1 day 1
was untouched, which is exactly what the global-assignment fault would have corrupted. Week 1 / Day 3 opens
**S1D3 Pierna**. No console errors.


---

## 49. Reading a brand's numbers off the web

The generic fallback (§ 44) answers "Medalla Light" with *generic light beer*. Useful, but it is not the
product. This step looks the product itself up on the web when **no database has it**.

### Order, and why it changed

Built first as the last resort — web search only when there was no generic equivalent, which is what was
asked for. Testing showed that ordering is close to useless, and worse, it leaves a wrong answer standing:

> **"Export Sodas Royal Border"** — a cracker. The generic step read "Sodas" as a soft drink, answered
> *refresco*, and returned **12 cal for 30 g**. The real product is around ten times that. A wrong food
> labelled "aproximación" still reads like an answer, and because the generic step almost always returns
> *something*, the web step would almost never have run.

So the order is now: **databases → the web (the real product) → a generic (an approximation)**. With that,
Export Sodas resolves to "Royal Borinquen Export Sodas Crackers" and Medalla Light to "Medalla Light Beer".
Flipping back is one block move, and the reasoning is in the code comment.

### What it does

`searchWebForFood()` — `claude-haiku-4-5` with the `web_search_20250305` server tool, `max_uses: 2`, and a
structured-output schema. It asks only for **published** values plus the page they came from, and accepts
`found: false` as a correct answer. The reply is turned into a normal candidate and goes through the same
`macrosForCandidate()` scaling as every other source, so units, counted amounts and the § 43 amount model
all behave identically.

A serving that also carries a weight ("4 galletas (30 g)") is converted to a true per-100 g, so the client
can then ask for it in grams or ounces. Without that weight it can only be scaled in the serving's own unit.

### This is the documented exception to the "no model numbers" rule

Everything else obeys § 44's rule: **macros come from a food database, never from a model.** These numbers
come from a web page the model read, so they are not database-verified, and the result says so:

- source reads **"Búsqueda en internet"**, never a database name;
- always `approx: true`, so the screen shows it in the warning colour, not the success colour;
- the note names the domain and says *"Revísalo contra el empaque"*;
- a **"Ver la fuente"** link to the page, on both the web and the app. Built as a real element with
  `rel="noopener noreferrer"`, never interpolated into HTML — the URL came from a page a model read;
- it only ever pre-fills the form. Nothing is saved until the client presses add.

**Accuracy, honestly:** in spot checks it found the right product every time, but the numbers vary by
source — Medalla Light came back as 98 cal from one page and 97 with different carbs from another, and
Export Sodas looked low against a typical cracker panel. Treat it as a good starting point, not a label
reading. The exact route for a local brand is still the **label scanner**, and once anyone logs that
product its numbers live in the community library (§ 43) and the web is never consulted again.

### Cost control

Billed **per search** on top of tokens, so: it runs only when every database missed, at most 2 searches per
lookup, behind its **own** daily cap per client (`FOOD_LOOKUP_WEB_DAILY_LIMIT`, default 5) kept separate
from the cheap token-only calls so one can never spend the other's budget, plus the global monthly cap.
`FOOD_LOOKUP_WEB_SEARCH=false` switches it off; `FOOD_NLP_ENABLED=false` switches it off with the rest.

### Tests

`scripts/test-food-lookup.mjs` is now **37 checks** and still runs with the AI off, so it stays free and
deterministic — the two added checks cover the clearer "cannot convert" message, which now names the unit
the food is actually measured in instead of suggesting the one the client just typed.

The web path itself was verified by hand against the live API (a handful of billed searches): the tool
works on `claude-haiku-4-5` with structured outputs, a failed search returns a 200 with an error block
rather than throwing, and the browser shows the reading, the warning colour, the domain and the source link.


---

## 50. Dependency audit, and a CSS rebuild that was overdue

### The audit

`npm audit` reported 16 advisories. The severity words describe the worst case for *any* app using a
library, so the only question that matters is **whether a stranger's request can reach it**:

| Reaches the server | Build-time only (this Mac) |
|---|---|
| `proxy-addr`, `qs`, `body-parser` (via express), `multer`, `mongoose` | `postcss`, `braces`, `nanoid`, `source-map-js`, `micromatch`, `fast-glob`, `chokidar`, `brace-expansion`, `postcss-selector-parser` — all via **tailwindcss** and **eslint**, which never ship |

`npm audit fix` (Angel ran it; **never** `--force`, which would install Tailwind 4 and break the CSS build)
patched all five that matter — express 4.22.2 → 4.22.3, multer 2.2.0 → 2.4.0, mongoose 8.24.0 → 8.24.5,
proxy-addr 2.0.8, qs 6.16.1, body-parser 1.20.8 — and left 7, every one of them inside Tailwind's build
chain. `package.json` was not touched; only the lockfile moved.

### Testing after the upgrade

**273 automated checks**, all passing: routes 59, food scaling 49, deactivated-client gate 39, library
servings 23, Calcular macros 37, and the WebRTC signalling engine 66 (that last one specifically because
`ws` moved to 8.21.3).

**multer got its own pass**, as the largest jump and the one handling uploads: no file → 400; a real image
→ parsed and handed to Cloudinary (which failed only because the credentials were deliberately blanked,
proving the file arrived); a non-image → rejected by the filter with a clean 400, not an HTML error page.

**In a browser:** login, logging a food, and a food search (200, 14 results) — exercising express, qs,
body-parser and mongoose end to end. Tailwind's own build still runs.

### The thing the audit accidentally caught

Rebuilding the CSS to check Tailwind still worked produced a **changed `output.css`** — and the diff was not
noise. Seven classes used by UI shipped earlier that night were **missing from the committed file**:

```
-mt-2  basis-full  disabled:opacity-50  hover:opacity-100
min-w-[5rem]  text-yellow-200  text-yellow-300/80
```

That is § 38's purge trap, and I walked into it: classes were added to `app.js` and `npm run build:css` was
never run, so in production the amount hints were not yellow, the Calcular macros button did not dim while
disabled, and the unit box had no minimum width. Cosmetic, but live. **Any change that introduces a Tailwind
class needs `npm run build:css` in the same commit.**

---

## 51. What IP does the server actually see?

`GET /api/health/ip` — **superadmin only**, read-only. It reports `req.ip`, `req.ips`, the socket address,
the proxy headers, the value the rate limiters would bucket on, and a plain-language verdict.

### Why it exists

Railway puts a proxy in front of the app, and Express only believes the proxy's `X-Forwarded-For` header
when `trust proxy` is set. **This app has never set it** (`trustProxySetting: false`), so `req.ip` is
whatever opened the TCP connection — behind a proxy, the proxy, *identical for every visitor*.

`express-rate-limit` keys on `req.ip` unless given a `keyGenerator`. Three limiters rely on that default:

| Limiter | Window | Max |
|---|---|---|
| `authLimiter` (login, password reset) | 15 min | 10 |
| `inviteLimiter` | 1 hour | 20 |
| `contactLimiter` | 1 hour | 5 |

If every request looks like one IP, those are not per person — they are **platform-wide**. Ten failed logins
from anyone would lock out every client for fifteen minutes. (`lookupLimiter` is unaffected; it keys on the
signed-in user id.)

This also decides whether the `proxy-addr` advisory in § 50 applied: it is about spoofing through a trusted
subnet, and nothing was trusted, so it did not.

### Verified

Superadmin 200, ordinary trainer 403, client 403, signed out 401. Called directly it reports the real
caller and says nothing needs fixing. Called with an `X-Forwarded-For` header — simulating Railway — it
reports `behindProxy: true`, shows the rate-limit key is still the socket address, and says so.

### Answered: `trust proxy` is 2, not 1

The live server was read on 2026-10-21 and reported exactly the predicted hole:

```
x-forwarded-for:  24.41.250.44, 79.127.217.66
x-real-ip:        24.41.250.44
socket:           ::ffff:100.64.0.3        (100.64.0.0/10 — carrier-grade NAT)
reqIp:            ::ffff:100.64.0.3        ← the proxy, for every visitor alike
verdict:          BEHIND A PROXY AND NOT TRUSTING IT
```

**Two forwarded hops, not one.** `79.127.217.66` is Datacamp/CDN77 San Jose, which is where Railway's
edge network runs; `100.64.0.0/10` is their internal proxy. So the chain is client → edge → internal
proxy → app. Railway's generic advice of `1` would have bucketed everyone behind the edge together —
better than one global bucket, still wrong.

`server.js` now sets `trust proxy` to **2** (overridable with `TRUST_PROXY_HOPS`, should the topology
ever change). With 2, `req.ip` is the visitor and the three default-keyed limiters count per person.

### Why 2 cannot be forged — and why 3 could

`proxy-addr` lists the socket address followed by `X-Forwarded-For` read right-to-left, trusts the first
`n`, and takes the next one along. A client who prepends a fake entry only makes the list **longer on the
left**, so with the hop count set to the real number, the fake never reaches the chosen position:

| `X-Forwarded-For` | `req.ip` with `trust proxy = 2` |
|---|---|
| `24.41.250.44, 79.127.217.66` (normal) | `24.41.250.44` ✓ |
| `203.0.113.7, 24.41.250.44, 79.127.217.66` (client forged a hop) | `24.41.250.44` ✓ — forgery ignored |
| `24.41.250.44` (only one real hop) | `203.0.113.7` ✗ — **this is why a bigger number is not safer** |

The last row is the danger: trusting more hops than exist means trusting the part of the header the
client wrote.

### Which build is running

The first thing the endpoint returns is the build, because "did my deploy land?" was being answered by
inference — checking whether some file had appeared, or whether a field existed in a response:

```json
"build": {
  "commit":    "5b49921",
  "branch":    "main",
  "message":   "trust proxy = 2, measured on the live server …",
  "startedAt": "2026-10-31T05:09:23.886Z",
  "running":   "hace 3 días"
}
```

Match `commit` against what was pushed and the question is closed. `running` is how long *this process*
has been up, which on Railway is how long ago the deploy went live.

Read **once at boot**, never per request, from `RAILWAY_GIT_COMMIT_SHA` / `_BRANCH` / `_COMMIT_MESSAGE`.
Running locally there is no such variable, so it falls back to asking git (`rev-parse`, not reading
`.git/refs` by hand — `git gc` packs those away). A host with neither reports `null` rather than
guessing. Verified in all three states: the git fallback returned the real local SHA and subject line,
Railway's variables took precedence over git and a multi-line commit message was truncated to its first
line, and with `git` removed from `PATH` the server still booted and the endpoint still answered.

### The endpoint now proves it on every call

`/api/health/ip` no longer just reports — it re-runs the pick with a fake entry prepended to the real
chain and reports `spoofable`, plus `forwardedHops` and `agreesWithRealIp` (Railway's `x-real-ip` is an
independent read on who the visitor is). If Railway ever changes its topology, the verdict says
*"TRUSTING TOO MANY HOPS … lower it to N"* instead of the hole quietly reopening.

### Verified

Against an isolated local server, with the chain simulated by hand:

| Request | Result |
|---|---|
| Real 2-hop shape | `reqIp` = the client, `spoofable: false`, agrees with `x-real-ip` |
| Client prepends `203.0.113.7` | `reqIp` **unchanged** — the forgery is ignored |
| Chain shrinks to 1 hop | flagged `spoofable: true`, *"lower it to 1"* |
| No `X-Forwarded-For` at all | flagged, rather than hidden behind "nothing to fix" |

And end to end on the limiter itself: 10 failed logins from one client IP, 11th → **429**; a *different*
client behind the same proxy → **400**, not locked out; the first client still **429**. Before this, the
11th failed login from anyone locked out every client for fifteen minutes.

---

## 52. "Macros de hoy" / "Macros de esta semana"

The rings on the client screen and on the client's Inicio now have a switch. **Hoy** is what was always
there. **Esta semana** rolls the same four rings up Monday → Sunday and adds a band that answers the
question the daily numbers never could.

### Why the week is the real unit

The plan is written in calories per day, but fat is lost by the week. A **−250 kcal/day** deficit is
**1,750 kcal** over seven days — half a pound. **−500** is **3,500** — a pound. A client can land every
single day "close enough" and still miss the week, or eat 1,200 extra on one Saturday and never see why
the scale did not move. The daily ring hides both.

**The weekly number is never typed in anywhere.** It is whichever deficit/surplus pill is selected in
*Macros Recomendados*, times seven:

| Objetivo | Per day | Per week | Roughly |
|---|---|---|---|
| Mantener | 0 | 0 | hold |
| Déficit −250 | −250 | **−1,750** | ≈ 0.5 lbs |
| Déficit −500 | −500 | **−3,500** | ≈ 1 lb |
| Superávit +250 | +250 | +1,750 | ≈ 0.5 lbs |
| Superávit +500 | +500 | +3,500 | ≈ 1 lb |

Change the pill and the weekly target changes with it. Nothing else to configure.

### What the band shows

```
BALANCE DE LA SEMANA                                   META SEMANAL
−1,750 kcal                                            −1,750 kcal
≈ 0.5 lbs · mantenimiento 2,598 kcal/día               Déficit −250 × 7 días
[██████████████████████████████████████████████████]
Semana cerrada con un déficit de 1,750 kcal (≈0.5 lbs). Meta cumplida.
7 de 7 días registrados
```

- **The big number is what has actually been banked** — Σ (eaten − maintenance) over the logged days — and
  the bar tracks that same number, so the two can never disagree.
- **The sentence carries the projection.** Mid-week it reads *"Al ritmo de esta semana llegas a −1,988
  kcal"*. Once the week is closed it stops projecting and reports the real total.
- Green = on plan, gold = short of it, red = going the other way.
- Maintenance is the calculator's own figure (`lean mass × 11 + 800`) from the latest evaluation, or is
  backed out of the saved target when there is no measurement on file. With no measurement **and** no
  target, the band is replaced by one line asking for an evaluation — the rings still work.

### The four rules that keep the number honest

1. **Monday → Sunday**, the same week the Inicio stats already use.
2. **Only today and earlier count.** A client who pre-writes tomorrow's lunch (see § 47 — they do) must
   not see it inflate this week.
3. **A day with no calories on it is not "ate nothing".** Counting it would invent a whole maintenance
   day of fake deficit. Such days drop out of the balance, and the card says *"5 de 7 días registrados ·
   2 días sin registrar no cuentan en el balance"* so the number can be read for what it is. Their water
   still counts toward the water ring. A week with **nothing** logged reports *unknown*, not a flat zero.
4. **Maintenance is rounded before it is used**, to the whole number the card prints. Without that, a
   client who ate their prescribed 2,348 kcal every single day was told they missed the week by 3 kcal —
   the error being the half-calorie the formula carries, not anything they did.

### Where the code lives

| File | What it is |
|---|---|
| `public/macro-week.js` | the whole calculation — `weekRange`, `summarise`, `verdict`, `maintenanceFrom`; a browser global, loaded before `app.js` |
| `FitBySuarez-mobile/lib/macroWeek.ts` | the phone's mirror of the same |
| `scripts/macro-week-cases.json` | the cases **both** are run against, so they cannot drift apart (§ 43's rule) |
| `scripts/test-macro-week.mjs` | `node scripts/test-macro-week.mjs` — 119 checks |
| `FitBySuarez-mobile/scripts/test-macro-week.ts` | `npx -y tsx scripts/test-macro-week.ts` — 118 checks |
| `renderMacroRangeCard()` in `public/app.js` | the card itself, drawn identically on the trainer's client screen and the client's Inicio |

The choice of Hoy/Esta semana is remembered in `localStorage` under `macroRange`, so it follows the user
between the two screens. On the phone it is component state and resets with the app.

`client_inicio.html` used to carry ~130 lines of hand-written ring markup plus a `setRing()` helper in
`app.js`; both are gone, replaced by one `<div id="macro-range-card">`. The trainer screen's private
`ringCol()` is gone the same way. **One renderer, two screens** — a change to the card can no longer land
on one and miss the other.

### Verified

119 + 118 automated checks, plus the card driven in a browser against a throwaway local database (never
production) with three seeded clients: a week eaten exactly on plan (green, *Meta cumplida*), a week that
drifted into surplus on a cut (red), and a bulk week with two days never logged (gold, *te quedaste a
1,000 de la meta*). Checked on the trainer's client screen, on the client's Inicio, at phone width, and on
the phone app itself. No new console errors; `npm run build:css` run (§ 38).

### Also in *Macros Recomendados*

**"Meta calórica semanal", next to the daily one.** The objective is chosen on that panel, so the week it
implies belongs there too — no one should have to open the weekly card to see it:

```
Meta calórica diaria  2,348 kcal      Meta calórica semanal  16,436 kcal
                                      Déficit −1,750 kcal/semana ≈ 0.5 lbs
```

It is the daily target × 7, and the line under it is the chosen pill × 7 in the pill's own colour, with
what that weighs (3,500 kcal ≈ 1 lb). Both update live as the objective or the ratios change, before
anything is saved. "Mantener" says *"Mantenimiento · sin déficit ni superávit"* instead of a figure.

**The percentage boxes were not centred.** Chrome and Safari reserve room on the right of an
`<input type="number">` for the spinner arrows even while they are invisible, then centre the value in
what is left — so `40` sat noticeably left of the box's middle. `src/input.css` now strips the arrows from
number inputs **the app has explicitly centred** (`input[type="number"].text-center`), which is all 18 of
them; number inputs that are not centred keep their spinners. One rule, no markup changes, and it fixes
every box of this kind in the app rather than the three that were reported.

---

## 53. "¿Aplicar el cambio a las otras semanas?"

A program is built by writing one week and pasting it into the rest. Then the day gets refined — an
exercise swapped, sets fixed — and every copy of it in the other weeks is quietly stale, to be fixed by
hand, one at a time, from memory. That is how a twelve-week program drifts out of sync with itself.

Now, when a day is saved in the program builder, the other days that held **the same routine** are found
and offered:

```
¿Aplicar el cambio a las otras semanas?
Otros 2 días tenían esta misma rutina antes de tu cambio.
Desmarca los que no quieras actualizar.

  ☑ Semana 2 · Día 1          Core, Chest & Back
  ☑ Semana 4 · Día 1          Core, Chest & Back

  [ Solo este día ]      [ Aplicar a 2 días ]
```

### How a "copy" is recognised without any lineage

Nothing in the data says two days are copies of each other, and nothing can: the programs already in the
database carry no such record, and adding one now would only help programs built from tomorrow on.

But a copy is recognisable without lineage — **before the edit, the copies were identical to the day being
edited.** So the day's content is captured *before* the overwrite and compared against every other day in
the program. This works on every program already saved, which is the whole point.

### The rules, and why each one is a refusal

The wrong answer here overwrites a trainer's work, so most of the logic is about what *not* to offer:

| Rule | Why |
|---|---|
| A day that was **already different** is never offered | It was made different on purpose |
| A day already holding the **new** version is never offered | Nothing to do |
| A day that was **blank** before the edit offers nothing | Otherwise filling one blank day would offer to fill every blank day in the program |
| Saving with **no change** asks nothing | There is nothing to carry |
| Case and runs of whitespace are ignored | "Press  de Banca" still matches "Press de banca" |
| A demo **video** makes two days different | One copy with a video and one without are not interchangeable. The website stores a clip on `video` and the phone on `videoUrl`; **both are read**, or a day edited on one surface would look identical to a day edited on the other |
| Item ids and the day's **nutrition** are ignored | Neither is part of the routine; nutrition stays with its own day, exactly as pasting a day already behaves |

Exercise order, sets/reps, superset flags, warmup/cooldown text and items, and rest vs. active rest all
count as part of the routine.

### One request, one sync

The question is asked **before** the save, not after, so the edited day and every day it is applied to go
up in a single `PUT /api/programs/:id`. Assigned clients are therefore re-synced once, and the existing
`_sync` toast reports the real total.

### Undo

The toast carries **Deshacer** for 12 seconds — longer than the usual toast, because this one changed
several weeks at once and the trainer is still reading the grid. It undoes **the copy, not the edit**: the
day actually worked on keeps its new version, and every day the change was carried to goes back to what it
was. The record lives in `localStorage` (`fbs_routine_propagation`, 24 h, last 10), so it survives a
reload, and it is written only *after* the server confirms the save — "Deshacer" can never offer to undo
something that was never stored.

### Where the code lives

| File | What it is |
|---|---|
| `public/routine-twins.js` | all of the matching logic — `signature`, `find`, `plan`, `dayHasContent`; a browser global, loaded before `app.js` |
| `FitBySuarez-mobile/lib/routineTwins.ts` | the phone's mirror of the same |
| `scripts/routine-twins-cases.json` | the cases **both** are run against, so they cannot drift apart |
| `scripts/test-routine-twins.mjs` | `node scripts/test-routine-twins.mjs` — 53 checks, no server |
| `FitBySuarez-mobile/scripts/test-routine-twins.ts` | `npx -y tsx scripts/test-routine-twins.ts` — 53 checks |
| `askToPropagateRoutine()` in `public/app.js` | the tick-list dialog |
| `saveRoutine()` in `public/app.js` | captures the "before", asks, applies, and stores the undo |
| `window.undoRoutinePropagation()` | restores every carried-to day in one request |
| `ApplyToOtherWeeks` in the phone's `programa-builder.tsx` | the same prompt on the phone |

`snapshotDayToHistory()` now shares `dayHasContent()` with this module, so "is this day blank" has one
definition instead of two.

### Verified

39 automated checks, plus the flow driven in a browser against a throwaway local database (never
production) on a 4-week program whose Día 1 was identical in weeks 1, 2 and 4 while **week 3 had been
tailored by hand**:

- the dialog offered weeks 2 and 4 and never week 3;
- unticking a week updated the button to "Aplicar a 1 día" (singular);
- applying wrote weeks 1, 2 and 4 and left week 3 byte-for-byte untouched, in **one** PUT;
- **Deshacer** restored only the carried-to week, leaving the deliberate edit in place;
- editing a one-of-a-kind day showed no dialog at all.

No new console errors.

### On the phone too

The phone has a full program builder (`programa-builder.tsx`), so the same prompt lives there: edit a day,
press **Guardar día**, and the copies in the other weeks are offered in a tick-list sheet with the same
wording and the same refusals. Applying writes the day and its copies in **one** `PUT`, exactly as on the
website, and the confirmation carries a **Deshacer** that restores only the carried-to days.

Without this, the help existed on the laptop and not in the trainer's pocket, and the same program would
behave differently depending on which one was in hand.

---

## 54. Recetas: the trainer's recipe book

A recipe is a **photo, an ingredient list, and what those add up to**. There is deliberately no method or
step list — these exist so a client can see an idea and put it straight into their diary, not to be
cooked from.

### Why this and not the AI recommender

`/api/meal-suggestion` already answers *"what do I eat right now to close today's macros"*. It is
AI-generated, costs credits per tap, and the ideas are not the trainer's. A coach is paid for their
method; the recipe book is the place that method lives. The two are complementary — the recommender
improvises, the book is what was prescribed.

### Where it lives

| Who | Where |
|---|---|
| Trainer | **Biblioteca → Recetas** (a fourth tab beside Programas / Librería / Videos) |
| Client | a **Recetas de tu entrenador** card in their Nutrición page, above the day's log |

A client sees **their own trainer's book and nobody else's**. The superadmin sees every trainer's, which
is how support sees what a client sees. A client with no trainer assigned gets an empty list, and the
section hides itself entirely when the book is empty — a promise with nothing behind it is worse than
silence.

### The macros are never stored

`recipeTotals()` sums them from the ingredients on **every read**. A stored copy drifts the moment an
ingredient is edited, and a wrong calorie count on a coach's recommendation is worse than no
recommendation. Summing twenty numbers costs nothing. Macros sent in a request body are ignored, and
negative or non-numeric values are floored at zero so a typo cannot poison a client's day.

### The number on the card is the number in the diary

Both go through one function, `recipeServingOf()` (mirrored in `server.js` and `public/app.js`), which
divides one ingredient by the servings and **rounds calories to a whole number there**.

This is not fussiness. Dividing by servings produces halves constantly, and the day's totals are summed
by MongoDB's `$round` — which is **banker's rounding**, so `194.5` becomes `194`, while the browser's
`Math.round` makes it `195`. The first version of this shipped a card promising 195 kcal against a diary
recording 194. Rounding per ingredient means no half ever reaches `$round`, and the test asserts the two
are equal rather than merely close.

### Adding to the diary reuses the atomic append

**Añadir a mi diario** posts the ingredients to `POST /api/nutrition-logs/food` — the same path every
other food uses (§ 47). So a recipe inherits the concurrency safety already proven there: two devices
adding at once cannot erase each other, and the day's totals are recomputed server-side rather than sent
by the client. No new write path was added.

If the recipe names a meal slot it goes straight there; otherwise the client is asked which meal. One
*serving* is added, not the whole list — the sheet says so when the recipe makes more than one.

### Delete archives, never erases

`DELETE /api/recipes/:id` sets `isArchived`. A client may have cooked from it yesterday; one mis-tap
should not take it out of the trainer's history. The test asserts the row is still in the database
afterwards.

### Files

| File | What |
|---|---|
| `RecipeSchema` / `recipeTotals` / `recipeServingOf` in `server.js` | model and the one place macros are computed |
| `GET/POST/PUT/DELETE /api/recipes`, `POST /api/recipes/image` | CRUD + Cloudinary upload (same helper as blog covers) |
| `renderRecipeLibrary` / `openRecipeModal` in `public/app.js` | the trainer's grid and editor |
| `renderClientRecipes` / `openRecipeView` in `public/app.js` | the client's browser, filters and detail sheet |
| `scripts/test-recipes.mjs` | 26 checks against an isolated server + database |

### Verified

26 automated checks, most of them about what must **not** happen: a client cannot create a recipe,
another trainer cannot read, edit or delete one, a client cannot write into someone else's diary, and the
book is unreadable signed out. Plus the full flow driven in a browser against a throwaway local database
— create a recipe, pick an ingredient from the food search (macros auto-fill), set two servings and watch
the per-serving figure halve, save, then sign in as the client, open it and tap **Añadir a mi diario**:
the ring went 2,348 → 2,154 remaining and the macro bars moved to exactly one serving. Checked at phone
width. No new console errors.

### Seeding the first five

`scripts/seed-recipes.mjs` holds Angel's five published meals (the yogurt breakfast, the chicken lunch,
the two David bars, the filet dinner, the evening shake). His posts give **meal-level** macros, but the
model sums a recipe from its ingredients — so the per-ingredient numbers are chosen to add up to exactly
the figure he published, and the script **asserts that before writing anything**. A card disagreeing with
his own post would be worse than not adding the recipe.

```bash
MONGO_URI=<db> TRAINER_EMAIL=you@example.com node scripts/seed-recipes.mjs --dry   # check, write nothing
MONGO_URI=<db> TRAINER_EMAIL=you@example.com node scripts/seed-recipes.mjs         # write
```

It upserts on (trainer, name), so re-running after an edit updates rather than duplicates — verified by
running it twice: `5 created, 0 updated` then `0 created, 5 updated`.

### Deliberately web-only

**The phone is not getting a recipe screen.** Decided 2026-10-31, after the web version shipped — this is
a settled scope call, not a gap waiting to be filled. Do not propose porting it again without Angel
raising it first.

The consequence to keep in mind: clients who use the app rather than the website will not see the recipe
book at all.

### Not built yet
- **Targeting.** Every client of a trainer sees the whole book. Pushing a specific recipe to a specific
  client is the obvious next step.
- **Reordering ingredients**, and framing the photo (`imagePos` is stored and honoured but there is no
  drag-to-reposition control yet).
- **No notes field.** Variations like "sometimes I mix whey into the yogurt, sometimes I add a bar if I'm
  still hungry" have nowhere to live — the model is ingredients and macros only, by choice.

---

## 55. Alimentos: who may change the shared food library

The shared library (`FoodLibrary`) is the list every client's food autocomplete reads. It had a hole
that had been there from the start:

**`POST /api/food-library` had no role check and upserted by name.** Any client logging "Arroz blanco"
with the wrong numbers silently rewrote the entry all the other clients then saw — and nothing in the
app could put it back. Adding was open, correcting was impossible, and removing did not exist at all.
The superadmin account had no more power over food than a client did.

### The rule now

| Action | Who |
|---|---|
| **Add** a food nobody has entered | anyone signed in — this is how the library grew |
| **Change** the numbers on one that exists | **superadmin only** |
| **Delete** one | **superadmin only** |
| **Count** a use (popularity ranking) | happens on every save, by anyone |

A client re-logging an existing food still gets `200` and still bumps `timesUsed`, so the ranking stays
honest — the numbers simply do not move. The response carries `created` and `changed` so a caller can
say what actually happened instead of "✓ saved" over a write that did nothing.

One helper, `upsertSharedFood()`, enforces this, and **both** write paths go through it:
`POST /api/food-library` and `POST /api/personal-foods/:id/submit-community`. The second had the same
hole and would otherwise have been a way around the first.

### The screen

**Biblioteca → Alimentos**, superadmin only — the tab is hidden for everyone else, and the routes 403
independently, so hiding it is a courtesy rather than the security.

Rows are sorted by how often each food is used, because the most-used entry is the one whose being wrong
costs the most. Click a row to edit it in place: name, the amount the macros are *for*, and the four
macros. Enter saves, Escape abandons. **Nuevo alimento** opens the same editor as a blank row at the
top, so creating and correcting look identical.

Delete is a **real delete**, not an archive — unlike a recipe. A wrong shared food is noise in every
client's autocomplete and the thing to do with it is make it stop existing. Nothing already logged
changes: a day's foods are copies, not references, which the confirmation says out loud.

### The "sin porción" filter

A food with no `servingAmount` is read back as if its numbers were **per 100 g** (§ 43). At the time of
writing that was **145 of 177** entries, and the effect is not subtle: "Huevos revueltos · 745 kcal" is
plainly a multi-egg plate, but a client picking it is shown 745 kcal per 100 g.

These are not broken rows — they are rows nobody ever told the app the portion for, and only the person
who weighed the food can. So the screen offers a **filter rather than a guess**: two chips, `Todos` and
`Sin porción`, each with its count, and the filtered list keeps the by-usage sort so the first rows are
the ones whose missing portion costs the most. Each row also marks "sin porción" in orange.

Twenty rows of work, in usage order, covers most of the real traffic. Guessing 145 portions would have
been faster and worse: a confidently wrong portion is harder to notice than a missing one.

### Edge cases that are handled

- `nameNorm` is uniquely indexed, so renaming one food onto another's name would throw a duplicate-key
  error. It returns **409** with the offending name instead of a 500.
- Negative or non-numeric macros are floored at zero.
- The search term is regex-escaped before it reaches `new RegExp` — `100% whey (vainilla)` is a
  perfectly ordinary thing to type and must not be read as a pattern.

### Verified

`node scripts/test-food-admin.mjs` — 23 checks against an isolated server and database. The one that
matters: a client POSTs 3000 kcal onto an existing food, gets a 200, `timesUsed` goes to 2, and the
stored value is **still 130**.

Driven in a browser as well: the list rendered in use-order, an entry was corrected in place and the
row re-read with the new number, a deliberately wrong "Pollo MAL ENTRADO · 3000 kcal" was deleted and
confirmed gone from the database, and signing in as an **ordinary trainer** showed the tab hidden and
`GET /api/admin/foods` returning 403.

## 56. Meal Prep: prescribed, not collected

Recetas is a **book to browse**. Meal Prep is the **plan to follow** — and the difference is who is
doing the thinking. The brief for this one was explicit: *offer the least amount of thinking to the
client, so their effort goes into following the plan rather than designing it.* Everything below
falls out of that sentence.

A plan is a list of weeks. A week carries its own objective and targets and **two preparations** —
Prep A and Prep B — that hit the same daily numbers. The point of two is batch cooking: three or four
days of one, three or four of the other, instead of the same plate seven nights running.

### Nobody has a plan until the trainer hands them one

The first two versions of this let a trainer put clients on a plan from a roster, and that was the
whole of it. It is the wrong shape for what a meal plan **is**: a prescription written from an
evaluation by the person who did the evaluating. A plan a client collected for themselves is not a
plan, it is a menu.

So there are three states, and only one of them is a plan:

| state | the row | what the client sees |
|---|---|---|
| nothing | no `MealPlanAssignment` at all | the button |
| `requested` | a row with `planId: null` | the button, spent, and the date they asked |
| `ready` | a row with a `planId` | the plan |

The gate is in `GET /api/my-meal-plan`, and it is a gate rather than a filter: while a plan is only
requested, **not one word of any plan is sent** — not a name, not a week, not the goals. There is
nothing on the wire to be read out of a response that should not have had it.

```js
if (a.status === 'requested' || !a.planId) {
    return res.json({ status: 'requested', requestedAt: a.requestedAt || null });
}
```

`status` defaults to `'ready'`, which is what makes this safe to deploy: every assignment written
before the gate existed keeps working exactly as it did.

### Asking is the client's whole part in it

`POST /api/my-meal-plan/request` is the only meal-plan write a client has besides their own swaps.
It upserts the row to `requested` and raises a `meal_plan_requested` notification — the only
notification in the app that is a **request** rather than a report, which is precisely why it is
worth acting on.

Asking twice does not notify twice. A client who taps the button again because nothing visibly
happened must not fill the trainer's bell with the same sentence; the pending request is already
sitting there to act on. The second call returns `repeated: true` and writes nothing.

> `meal_plan_requested` has to be in `NotificationSchema`'s enum. That enum is **strict**: a type
> missing from it makes `Notification.create()` throw a `ValidationError` that `createNotification()`
> swallows in its own try/catch, so you get no notification *and* no error.

### The personalisation is the amounts

Everyone eats more or less the same foods; what differs is how much. So the preparation sheet is a
plan picker, a start date, four macro numbers — **and every single amount in the plan, editable**.

```js
MealPlanAssignment.amounts  // [{ week, option, slot, name, amount }]
```

An entry is addressed by where the element sits plus what it is called — `overrideKey(week, option,
slot, name)`, lower-cased and trimmed — which is the same shape a swap uses. Two consequences, both
deliberate:

- A tuned amount is filed under the **plan's** food. Swap the salmon out and the number chosen for
  salmon stays behind, because it said nothing about the tilapia that replaced it.
- The same food in the other prep, or in another week, is a different address. Tuning Tuesday's
  chicken does not quietly move Thursday's.

Typing a number back onto the computed one, or clearing the box, **deletes the entry** rather than
storing a copy of what the arithmetic would have produced anyway. Same rule as a swap: putting the
original back is not a change.

And a tuned amount is shown **as typed**, without rounding — `amountLabel(item, true)`. Rounding
exists to turn arithmetic into something measurable; a number a coach chose is already measurable,
and moving 5.3 oz to 5 ¼ would be the app overruling the person who wrote the plan.

### The goals are frozen, and that is the point

`mealGoalsFor(assignment, macroSettings)` reads the goals **off the assignment**, falling back to the
client's live `macroSettings` only when the assignment has none — which is what a plan assigned
before preparation existed still does.

Freezing is the whole argument for this feature. If the plates tracked `macroSettings` live, a
weigh-in on Tuesday would silently rewrite Wednesday's dinner, and the trainer would find out from
the client. Instead the plan says what it said when it was prepared, and the panel points out that a
newer evaluation has landed:

```
Marisol Rivera · Semana 1 de 8 · 2 a mano · evaluación nueva del 2026-11-03   [Ajustar]
```

The default on a fresh sheet is the client's own `macroSettings` — the numbers the macro calculator
already applied from their latest evaluation. Not a second, slightly different calculation of our
own: one evaluation, one set of numbers, used everywhere.

**Usar la evaluación** resets the four macros and recomputes every box nobody has typed into. It
leaves the hand-typed amounts alone — those are decisions about a food, not about the macros, and
throwing them away there would be a surprise.

### A plate is elements, not a sentence

The first version made a plate one sentence — *"Salmón al horno (5 oz) con batata asada (5 oz) y
espárragos al vapor"* — on the theory that a sentence is the least to read. It was the wrong grain,
and the request that followed said why: a client does not want to replace *dinner*, they want to
replace *the salmon*. And a plan written for 125 g of protein is the wrong plan for someone eating
160 g, in a way that a sentence cannot express.

So a plate is a short list of **elements**, each one a food, an amount, and a **role**:

```js
{ name: 'pechuga de pollo', amount: 5, unit: 'oz', role: 'protein',
  alternatives: [{ name: 'pechuga de pavo', amount: 5, unit: 'oz', role: 'protein' }] }
```

The role — `protein | carb | fat | veg | free` — is the whole mechanism. It is what makes an element
swappable for the right kind of thing, and it is what decides whether the amount moves when the
client's macros are not the week's.

Still **no macro numbers on an element**. That rule has not moved: macros come from the food
database, and what was actually eaten is counted in the diary. The week's targets and the client's
own goals are both numbers a human typed, and scaling is arithmetic between them — it never invents
a calorie.

### The amounts are rewritten for whoever is reading them

`public/meal-item.js` holds the scaling, shared by the editor and the client's page:

```js
factorsFor(week, goals)   // { protein, carb, fat, veg: 1, free: 1 }
scaleItem(item, factors)  // the amount this client cooks
```

Each role follows its own target: protein elements scale by `goal.protein / week.protein`, carbs by
theirs, fat by theirs. **Vegetables and free items never scale** — doubling the spinach to close a
protein gap is not what a coach would write. A client whose protein goal is 160 against a week's 125
gets 5 oz of chicken turned into 5 ¾, and exactly the same two cups of greens.

Three guards, all of them load-bearing:

- **Clamped to [0.5, 2].** A goal typed into the wrong box must never tell somebody to eat eleven
  eggs.
- **A missing goal, or a week with no target for that macro, means 1.** No scaling rather than a
  guess.
- **The targets shown on top switch too.** When the amounts are the client's, the four tiles show the
  client's goals, not the week's. Showing 125 g over plates that add to 160 g would be two different
  plans on one screen.

There used to be a pill that put the plan back the way the trainer wrote it. It went when the plan
became something the trainer prepares per client: what the client is looking at now **is** the plan
as their trainer wrote it, so there is no second version to switch to.

### The round trip is the thing that breaks

The editor writes an element as **one line** — `4 ½ oz pechuga de pollo | 4 ½ oz pavo` — and parses
whatever the trainer leaves behind. That means anything `amountLabel` can *print*, `parseLine` has to
be able to *read*, or an amount the app rendered itself silently becomes part of the food's name on
the next save. That exact bug shipped in the first build of this: `4 ½` printed, `4` parsed, and the
plate came back reading *"½ oz pechuga de pollo"*.

So the glyphs are a closed set shared by both directions, and `scripts/test-meal-items.mjs` runs the
whole shipped template through `itemText → parseLine` and asserts every one of its 202 elements and
309 alternatives comes back unchanged. A property test, because the failure is invisible in any one
case.

Rounding lands on measures a person owns a tool for:

| unit | lands on |
|---|---|
| `g`, `ml` | the nearest 5 above 20, exact below |
| `oz`, `lb`, `kg`, `l` | the nearest quarter — it comes off a scale |
| cups, spoons, counted things | ⅛ ¼ ⅓ ½ ⅔ ¾ — the ladder a cook uses |

The third is there on purpose. Snapping ⅓ taza to ¼ taza would be the app quietly rewriting a measure
the trainer chose.

### Two schemas, because a swap is not an edit

```js
MealPlan            // trainerId, name, weeks[{ objective, calories, protein, carbs, fat, deficit,
                    //   options[{ key, label, meals[{ slot, text,
                    //     items[{ name, amount, unit, role, alternatives[{ name, amount, unit, role }] }] }] }] }]
MealPlanAssignment  // planId (null until prepared), clientId (unique), trainerId, startDate, option,
                    //   status: 'requested' | 'ready', requestedAt, preparedAt,
                    //   goals{ calories, protein, carbs, fat }, evalDate,
                    //   amounts[{ week, option, slot, name, amount }],
                    //   swaps[{ week, slot, from, text, amount, unit, role }]
```

`meals[].text` survives as the plate's sentence, but it is **derived**: the server rebuilds it from
the elements on every save, so there is never a stale copy sitting next to the real thing. A plan
written before elements existed has only its text, and the client's page still renders it — one
plate, one swap, exactly the behaviour it shipped with.

The plan belongs to the trainer. What a client changed belongs to the **assignment**. Two clients on
the same plan can swap different dinners and neither sees the other's, and the trainer's plan stays
the plan. `clientId` is unique: one client follows one plan at a time, so assigning a client to a plan
takes them off whatever they were on without a second step.

### The week is counted, not set

```js
const mealPlanWeekFor = (startDate, weekCount) => { /* floor(daysSince(start) / 7) + 1, clamped */ };
```

A plan that needs someone to remember to move clients along is a plan that stops advancing in week
three. The client's week comes from their start date, every read, so the page opens on the right week
with nothing asked and nothing to maintain.

Both ends of the range are clamped rather than left to arithmetic. Before the start date there is no
week zero — they see week 1. Past the last week they **hold on the last week** instead of falling off
the end into a blank page, which is what an unclamped index would give them on day 57 of an 8-week
plan.

### "Not this one"

Every element is a row you can tap. What the sheet offers is **the same role in the same slot**: the
plan's own element first, the alternatives the trainer wrote for it, then every other prep's element
of that role — and all of them shown at this client's amounts, so the choice is made in the numbers
they will actually cook.

Role matching is what keeps the sheet honest. Swapping the chicken offers proteins; it does not offer
the rice. And a plan with no alternatives at all **still** offers the other prep's protein, so a
plain two-prep plan already answers the question. Alternatives are a trainer adding choices, not the
thing that makes swapping work.

A swap is keyed by `(week, slot, from)` — where `from` is the **name of the element it replaces** —
and stores the replacement outright, amount and role included, so it scales like anything else.
Keying on the name rather than a position is the decision worth the words:

- Two changes to one plate coexist. Replacing the salmon and the rice is two rows, not one
  overwriting the other.
- The change follows the food. A client who swapped the oatmeal gets their swap in whichever prep the
  oatmeal appears in, and flipping between Prep A and Prep B does not undo it. In a prep that has no
  oatmeal, it simply does not apply — and the plate's *"N cambios"* counts only the changes you can
  see on the plate in front of you, not the ones stored for the other prep.
- Putting the original back is just picking the original. The client sends an empty text, and the
  server **deletes the row** rather than storing a copy of what the plan already says.
- An empty `from` is a whole-plate swap, which is how plans written before elements still work.

Sending the same `(week, slot, from)` twice replaces the row. Without that the array grows forever
and the newest choice stops being the one that shows.

### Two ways in, and they do different jobs

`PUT /api/meal-plan-prep/:clientId` is the one that matters: one client, their own frozen goals,
their own amounts. It is the only route that can turn a `requested` row into a plan somebody can
read, and it clears the request by doing so.

Moving a client to a **different** plan drops their swaps. Those name foods that are not on the new
plan's plates, and a swap pointing at nothing is worse than no swap at all. Re-preparing the *same*
plan keeps them.

`DELETE /api/meal-plan-prep/:clientId` removes the row entirely — plan, request and all — so the
client is back to the button with nothing half-authorised left behind.

**Asignar en grupo** is the fast path: `PUT /api/meal-plans/:id/assignments` takes the whole list of
client ids. It writes `status: 'ready'` with no frozen goals, so those clients' amounts come from
their live `macroSettings` — the behaviour this feature shipped with. Preparing them afterwards
freezes the numbers and is what the sheet is for.

The roster takes the whole list of client ids. Clients dropped from the
list come off the plan; clients already on it keep their start date **and their swaps**, because
`$setOnInsert` only fires for a client new to the plan. Re-saving the roster to add one person does
not reset the other six to week 1.

The incoming ids are intersected with the trainer's own clients before anything is written, so a
crafted id cannot put another trainer's client on this plan. The response says how many were actually
assigned, which is how the test catches it.

### The editor: one line per element

A role dropdown on every row would have been 128 selects in an open week. Instead a row is a **role
badge, a line, and an ×**, and the badge is a button: one tap cycles P → C → G → V → ·, recoloured in
place without re-reading the form. The line carries the element and its alternatives separated by
`|`, which keeps typing a plan about as fast as typing the sentence used to be:

```
5 oz pechuga de pollo | 5 oz pechuga de pavo | 5 oz lomillo de cerdo magro
```

Opening a plan that predates elements splits its sentence on commas, *y*, *con* and *más* into
editable lines. It is a head start, not a conversion: nothing is stored until the trainer saves, and
whatever the splitter gets wrong is one line to fix.

### The sheet: 202 boxes that stay put

The preparation sheet renders one week at a time, the same way the plan editor does — eight weeks of
amounts expanded at once is a wall. Which means the open week is the **only** week in the DOM, so
the overrides cannot be read off the inputs at save time: they live in a `Map` that the `input`
handler keeps current. A number typed into week 2 survives opening week 5 and coming back.

Each row is the food, a number box, and the measure the client will actually read:

```
● avena en seco        [ 0.67 ]  ⅔ taza
● pechuga de pollo …   [ 8    ]  8 oz     A MANO
```

Two things in that line rather than one, on purpose. A third of a cup is `0.3333333333` as a number
and **⅓** as a measure; the box holds the number you can type over, and the label beside it is what
lands on the client's phone. The label follows the box as you type, without a re-render.

### The template

Building an 8-week plan by hand is 64 plates of typing, and a feature nobody can face starting is a
feature nobody uses. `public/meal-plan-template.js` holds a full 8-week progressive plan —
maintenance down to −500 kcal, protein held at ~125 g the whole way, two preps a week — and **Usar
plantilla** loads it into the editor, where every line is editable before saving. It ships **202
elements with 309 alternatives already written**, so the swap sheet has something in it on day one
rather than after an evening of data entry.

It lives in its own file rather than in `app.js` because it is prose, not logic, and 200 lines of
prose buried in a 17k-line file is prose nobody finds. It is a starting point: editing a saved plan
never touches the template.

### Edge cases that are handled

- A week with no preps is **dropped** by `cleanMealPlanWeeks` rather than stored empty, so a
  half-built week cannot reach a client as a blank day.
- Removing week 3 of 8 renumbers the rest to 1–7; it does not leave a gap.
- Collapsing or removing a week in the editor reads the form into the draft **first**. Re-rendering
  without that would wipe whatever was typed into the open week.
- Retiring a plan archives it *and* deletes its assignments, so nobody is left following a plan their
  trainer has retired.
- Deficit is stored as a magnitude. The sign lives in the label, not the data.
- A pending request has `planId: null`, so it is **not** counted as a client on any plan. A card
  claiming "1 cliente" for somebody who has only asked would be the card lying.
- A malformed `planId` or `clientId` is caught before the query. Letting Mongoose throw on a cast
  would turn a plainly bad request into a 500.
- An `amounts` entry with no name, or an amount of 0, addresses nothing and is dropped server-side
  as well as client-side.

### Verified

`node scripts/test-meal-plans.mjs` — **75 checks** against an isolated server and database. The ones
that matter: nothing of any plan is sent while it is only requested; asking twice does not notify
twice; a trainer gets 404 on another trainer's client and a client gets 403 on their own sheet; the
goals come back frozen at 200 g while the client's own `macroSettings` still say 190; one client's
tuned amounts are invisible to another client on the same plan; re-preparing the same plan keeps
swaps and moving to another plan drops them; a pending request is not counted as a client on a plan;
another trainer's client is silently refused by the roster (2 assigned, not 3); 15 days in is week 3;
and two elements in one plate are two swaps, not one replacing the other.

`node scripts/test-meal-items.mjs` — **54 pure checks**, no server: the parsing, the display ladder,
the clamp, which role follows which target, element addresses ignoring case and spacing, and the
whole shipped template through the round trip.

Driven in a browser as well, both roles, on an isolated stack. The client's page showed the request
card and nothing else, the button sent one request and spent itself (*"Se lo pediste el 3 de
noviembre"*), and the trainer's bell carried *"Marisol Rivera te pidió sus recomendaciones
nutricionales."* The Clientes panel put the request at the top in amber — **1 esperando por ti** —
the sheet opened on her evaluation's 2100 / 165 / 150 / 55 and said which evaluation that was, and
the 8-week template loaded 27 boxes into week 1. Chicken typed to **8** and oats to **0.5** were
marked *a mano*; a third box typed back onto its computed number was correctly **not** stored.
Authorising flipped her to **Semana 1 de 8 · 2 a mano**, and her page then read `avena en seco ½
taza` and `pechuga de pollo a la parrilla 8 oz` with every other amount computed — the swap sheet
showing 8 oz for the chicken and 6 ½ oz for its alternatives. Dropping her live macros to
1500 / 90 / 100 / 35 and adding a newer evaluation changed **nothing** on her plan, and the trainer's
row grew *evaluación nueva del 2026-11-03*. **Usar la evaluación** recomputed every untouched box
(1.33 → 0.75) and left both hand-typed amounts alone. Checked at 375 px, both roles, no horizontal
overflow.

---

## 57. Seco o cocido: the question every food has to answer

A cup of rice is about **205 g dry and 160 g cooked**, and the dry cup carries roughly three times the
carbohydrate. The same gram of chicken breast loses water and concentrates the other way. So "1 taza
arroz · 216 kcal" is not a number a client can act on until somebody says which one it is.

Until now the only place that fact lived was **inside the food's name**, written by hand and written
inconsistently. The shipped 8-week template said *"1 taza quinoa cocida"* in one week and *"1 taza
arroz integral"* in another. Both were written by the same person on the same afternoon; that is how
easily a naming habit fails.

It is a field now, **asked for wherever a food's numbers are entered** and shown wherever that food
appears.

### Four values, and the fourth is the interesting one

```js
'seco' | 'cocido' | 'na' | ''
```

`''` is not `'na'`. **`'na'` is somebody deciding the question is meaningless for this food**; `''` is
nobody having said anything. Fold them together and 172 unanswered foods silently become "doesn't
matter", which is exactly the claim we cannot make. Everything downstream respects the difference:
`'na'` and `''` both render no chip, but only `''` shows up in the **Sin seco/cocido** filter and only
`''` gets asked about.

Anything unrecognised — `'crudo'`, `'COCIDO'`, `null` — becomes `''`. Never the nearest plausible
answer.

### What it does not do

**It never converts.** Showing "⅓ taza en seco ≈ 1 taza cocida" would mean shipping yield ratios per
food, and we have no source for them — the house rule is that nutrition numbers come from the food
database and nowhere else. This feature makes sure nobody has to guess which of two numbers they are
looking at. It does not invent a third.

### Reading a name, without guessing

`fromName()` reports **only what a name already says** — "avena en seco", "Avena (cruda)", "salmón al
horno", "pechuga de pollo a la parrilla". It is used in three places, all of them pre-selections a
human is looking at:

- the ingredient picker, when the library has nothing stored;
- the template, where it saves annotating 42 lines that already say it;
- `scripts/backfill-food-state.mjs`, which is a **transcription, not an inference** — it fills only
  what a name states, leaves everything else for a person, and is a dry run until you pass `--write`.

A name that says *both* (`"arroz cocido en seco"`) returns `''`. That is a typo, not a food.

### Who gets asked, and the bug that taught us how

`matters(name)` decides whether to put the question. Too loose and it becomes noise people tap
through; too tight and the rice goes out unlabelled. The first version matched substrings, so `'res'`
matched inside **"f*res*as"** and strawberries were being asked whether they had been weighed raw or
cooked. It is anchored now — `\b(?:…)` — matched as a prefix, so `'lentej'` still catches "lentejas".

The list is grains, pasta and legumes (they absorb two to three times their weight in water), meat and
fish (they lose it), starchy vegetables, and the leaves that collapse to a fraction of their volume.
`'soya'` came out because it matched soy sauce.

### Asked, not assumed — but only where it changes a number

Blocking every save behind a three-way control would put a question in front of lettuce, and a
question asked about everything stops being read. So:

| where | how it is asked |
|---|---|
| Alimentos (shared library) | a three-way control in the row, **and** a blocking dialog on save when `shouldAsk` |
| the diary's Añadir alimento | a three-way control under the amount, shown only when `matters` |
| recipe ingredients | a tap-cycling badge; inherited outright when picked from the library |
| meal-plan elements | a tap-cycling badge beside the role badge — `?` → S → C → · |

Cancelling the dialog **abandons the save**. Nothing is assumed from a refusal to answer.

The cycling badge is the same choice the meal-plan role badge made: a dropdown per row would have been
128 dropdowns in one open week.

### The library learns, but cannot be overwritten

The shared library already had the rule that **creating is open and changing is the superadmin's
alone**. The state follows it with one deliberate addition:

```js
const fill = (!existing.state && cleanFoodState(food.state)) ? { state: cleanFoodState(food.state) } : {};
```

A client logging rice **can answer a question nobody has answered** — that is how the library stops
being blank — and can never change an answer that is already there. The response says `filledState` so
the caller can tell the truth about what happened. The client's own diary entry keeps whatever they
picked either way; one person's plate is not a vote on the library.

### It is a field, not a word in the name

`MealItem.itemText()` / `parseLine()` is what the plan editor writes and reads back on every save. A
state leaking into that string would turn "arroz (cocido)" into the **food's name** on the next save —
the same class of bug as the `4 ½` glyph round trip in § 56, and `scripts/test-food-state.mjs` asserts
against it directly.

The one place the words do appear in prose is `mealPlateText()`, the derived fallback sentence, and
even there it is skipped when the name already says it — or "avena en seco" comes out as *"avena en
seco (en seco)"*.

### One rule, two copies, one set of cases

The phone has its own copy (`lib/foodState.ts` in **FitBySuarez-mobile**), the same arrangement
`food-scale.js` uses. Both read **`scripts/food-state-cases.json`** in this repo, so the two cannot
drift apart unnoticed: the web suite and `npx tsx scripts/test-food-state.ts` on the phone run the
identical name-reading and who-gets-asked tables.

The server loads the browser file rather than keeping a third copy:

```js
const FoodState = (() => {
    const sandbox = {};
    new Function('self', fs.readFileSync(path.join(__dirname, 'public', 'food-state.js'), 'utf8'))(sandbox);
    return sandbox.FoodState;
})();
```

### The curated list answers for itself

`LOCAL_FOODS` is 275 hand-entered rows, and the risky ones already name their state — "Arroz blanco
(cocido)", "Avena (cruda)", "Pasta (cocida)", "Lentejas (cocidas)". So the state is **read off the
name at search time** rather than hand-annotated onto 275 rows. Nothing is asserted that the row did
not already say, and a row that says nothing still says nothing.

### Edge cases that are handled

- The diary's preview repaints on **every keystroke** in the amount box. The picker is rebuilt only
  when the food changes, or typing "250" would throw away the answer just given.
- A swapped-in meal-plan element carries **its own** state, so a client swapping dry rice for cooked
  quinoa is not left reading the state of the food they removed.
- A template line is one slot of one plate, so its alternatives inherit the line's state unless their
  own name says otherwise — which is why *"1 taza quinoa cocida | 1 taza arroz integral"* makes the
  rice cooked with no annotation at all.
- Tapping the chosen option again **clears it**. A mis-tap on a three-way control must not be
  permanent.
- `'na'` survives a round trip as `'na'`, not as blank.

### Verified

`node scripts/test-food-state.mjs` — **14 checks**, no server, driven off the shared cases file: every
value reads back as itself or as unknown; a name is read for what it says and nothing more; the
question is put only to foods that have an answer ("fresas" is not "res"); no food in the shipped
template leaves the question open where it has an answer (**289 of 511** elements and alternatives
state it, 0 gaps); and the editor's round trip gives the name back unchanged.

`npx -y tsx scripts/test-food-state.ts` in **FitBySuarez-mobile** — 7 checks, the same cases file, so
the phone's copy cannot drift.

`node scripts/test-food-admin.mjs` — 23 → **31**. The ones that matter: a client logging a food cannot
flip somebody else's answer but *can* fill a blank one (`filledState: true`), and neither touches the
macros; an unrecognised value is stored as unknown.

`node scripts/test-recipes.mjs` — 35 → **38**; `node scripts/test-meal-plans.mjs` — 75 → **80**,
including that a swap brings its own state and the fallback sentence carries it.

Driven in a browser, both roles, on an isolated stack. **Alimentos** showed `Sin seco/cocido 2` with
the apple correctly unflagged; saving a grain with no answer put up *"¿"Zz state avena (cruda)" se
pesa en seco o cocido?"*, **Cancelar left the field empty** and answering stuck. In the **diary**, a
library food pre-selected `cocido`, survived changing the amount from 1 to 2 tazas, was overridden to
`seco` by hand, landed in the day as **SECO** — and the shared library stayed `cocido`. The plan
editor showed two badges per row, cycled `? → S → C → · → ?`, and saved `avena en seco → "seco"`,
`scoop whey → "na"`. The client's plate then read *avena en seco* **SECO**, *pechuga de pollo a la
parrilla* **COCIDO**, *hojas verdes con pepinillo* **SECO**. Checked at 375 px with no horizontal
overflow.

---

## 58. Both ways of weighing a chicken breast

§57 gave every food a place to say whether its weight is raw or cooked. It did not give a client who
weighs raw anywhere to go. The curated database had **one** row per animal protein, and which way
that row had been measured was never written down — so it was decided by whoever typed it, years
apart, and they did not agree.

That is not a labelling problem. It is a wrong-number problem:

| | raw | cooked |
|---|---|---|
| Pechuga de pollo, 100 g | 120 kcal, 22.5 g P | 165 kcal, 31 g P |
| Carne molida 80/20, 100 g | 254 kcal, 17.2 g P | 272 kcal, 27 g P |
| Tilapia, 100 g | 96 kcal, 20.1 g P | 128 kcal, 26.2 g P |

Meat sheds roughly a quarter of its weight as water on the grill. 200 g of the same breast is 240
kcal raw and 330 kcal cooked. Log one as the other and a client's largest protein is a third wrong,
every day, in the direction nobody checks.

### Two rows, not one row and a conversion

The obvious fix is a yield factor: store one row, multiply by 0.75. It is the wrong fix, for the
reason §57 already gave — the house rule is that **macros only ever come from the food database**,
and a yield factor manufactures a number that no database was asked for.

So the same cut is simply two rows. A client who weighs raw picks the raw row and gets raw macros.
Nothing is converted, because nothing has to be:

```js
{ name: 'Pechuga de pollo (cocida)', serving: 100, cal100: 165, p100: 31.0, c100: 0.0, f100: 3.6 },  // fdc 171477
{ name: 'Pechuga de pollo (cruda)',  serving: 100, cal100: 120, p100: 22.5, c100: 0.0, f100: 2.6 },  // fdc 171077
```

Fourteen cuts are now paired this way: chicken breast, thigh and ground; ground beef 80/20 and
90/10; sirloin; pork chop and tenderloin; turkey breast and ground turkey; salmon, tilapia, cod,
shrimp and bacon. Every raw value, and every new cooked value, is a row of **USDA FoodData Central**
(Foundation / SR Legacy), and the trailing `// fdc NNNNNN` is that row's id — so the next person can
*recheck* a number instead of trusting it. The id is a convenience, not a requirement: most of this
list is curated and carries none. USDA happens to cover plain cuts of meat well, which is why these
particular rows could cite it. **Seven** of the cooked halves carry no id: those are the
curated numbers these foods always had, left exactly as they were, and they are the rows to check
first if a client's protein total ever looks wrong.

One of them did look wrong and was corrected on the trainer's call: `Muslo de pollo (cocido)` was
**209 kcal / 26 g P / 10.9 g F**, which is thigh *with the skin on*. Against the row the rest of the
pair comes from — thigh, meat only, roasted — it is now **179 / 24.8 / 8.2** (`fdc 172388`), a 17%
overstatement removed. Nutrition log entries store their macros at write time, so nothing already
logged moved.

Because the name carries the answer, `FoodState.fromName` reads these for free. Nothing was
hand-annotated.

### `state: 'na'` is for the rows whose name cannot say it

A can of tuna in water is not raw and not cooked — it is what it is. Before this, `matters('Atún en
agua')` was true (`atun` is in the list) and `fromName` returned blank, so the app would ask a
question with no answer, forever, every time anyone saved it. Those rows carry the answer explicitly:

```js
{ name: 'Atún en agua', serving: 85, cal100: 116, ..., state: 'na' },
```

and `localFoodWithState` prefers it over the name:

```js
const localFoodWithState = (f) => ({ ...f, state: f.state || FoodState.fromName(f.name) });
```

### What the test found that the request did not ask for

The new check — *"no curated food leaves seco/cocido open where it has an answer"* — was written for
the proteins and immediately failed on **65 other rows**. Prepared dishes, mostly: `Arroz con pollo`,
`Chili con carne`, `Chicharrón de cerdo`, `Puré de papa`. Every one of them would have interrogated a
client about a plate of rice and chicken.

They are now annotated by the answer they already had, with no macro touched:

- **`cocido`** — anything that only reaches a scale cooked: the whole *comida criolla* and fast-food
  sections, plus cooked beans and edamame.
- **`seco`** — rows whose numbers are the uncooked food and where cooking moves the weight: `Papa /
  Patata`, `Camote / Batata`, `Plátano maduro`, `Plátano verde`, `Setas / Hongos`, Brussels sprouts.
  All seven of these now have a cooked twin as well — see § 64.
- **`na`** — where the answer does not move the numbers, or there is no answer: broccoli, spinach,
  cabbage, kale, green beans, papaya, banana, oat milk, canned tuna.

**361 curated foods, 0 open questions.**

### Gotchas

- **Renaming a food renames its alias key.** `FOOD_ALIASES` is matched by `normalizeStr(key) ===
  normalizeStr(food.name)`, and `normalizeStr` only lowercases and strips accents — parentheses
  survive. `'Pechuga de pollo'` → `'Pechuga de pollo (cocida)'` silently loses every English alias
  unless the key moves with it.
- **Both halves answer the bare word.** `pollo` and `chicken` are aliases of *both* rows, so the pair
  comes up together and the client chooses. Only `raw chicken` / `pollo crudo` narrows it.
- The LLM prompts still tell the model to emit the plain generic name (`"Pechuga de pollo"`). That
  still finds both rows — `normName.includes(normQ)` scores 4 — so they were left alone.
- **`matters()` is a prefix list, so a new entry can catch a word it did not mean.** `'res'` once
  matched *fresas*; `'avena'` matches *Leche de avena*. The fix is not to loosen the list — it is to
  give the row an explicit `state`.

### Verified

`node scripts/test-food-state.mjs` — 14 → **19 checks**. The five new ones read `LOCAL_FOODS`
straight out of `server.js` rather than keeping a second copy (a copy would agree with itself forever
while the real list drifted): the database loads (**361 rows**), no row leaves the question open,
every one of the fourteen cuts has both a `seco` and a `cocido` row, the raw half of a pair is the
lighter one, and canned tuna is told the question does not apply rather than left blank.

Unchanged and still green: meal-items **54**, food-scale **49**, macro-week **119**, routine-twins
**53**, food-admin **31**, recipes **38**, meal-plans **80**. Mobile: `tsc --noEmit` clean, mirrored
suite **7**. Mobile needed no change — it reads the same search endpoint, so the pairs and their
badges arrive on the phone for free.

Driven against the live endpoint on an isolated stack. `pollo` returns *Pechuga de pollo (cocida)*
**COCIDO** 165, *(cruda)* **SECO** 120, *Muslo (cocido)* **COCIDO** 209, *(crudo)* **SECO** 121,
*Pollo molido (crudo)* **SECO** 143 — curated pairs ranked above the USDA and Open Food Facts
results, which come back blank-state as they should. `raw chicken`, `pork chop`, `bistec` and
`camarones` each surface their pair the same way.

---

## 59. The dropdown nobody could read

A client photographed the **Añadir a** meal picker with the list open. Every row was blank except the
one under their thumb.

The selects are dark controls: `bg-white/10` with `text-white` or `text-[#FFDB89]`. The `<option>`
children inherit that colour. But **the popup list is not the control** — the browser draws it as its
own OS-level surface, and on Android Chrome (and on any desktop whose OS is in light mode) that
surface is white regardless of the `color-scheme: dark` sitting on the select. Measured in a bare
document, an option computed to:

```
color:            rgb(255, 255, 255)
background-color: rgba(0, 0, 0, 0)      ← fully transparent
```

White text, no background of its own, dropped onto a white sheet. The highlighted row was legible
only because the browser forces contrast on that one.

The fix gives an option **both halves of the pair**, so it can never again inherit the text colour of
a dark control onto a light surface:

```css
select { color-scheme: dark; }
select option,
select optgroup {
  background-color: #1C1C1E;
  color: #FFFFFF;
}
select option:disabled { color: rgba(255, 255, 255, 0.4); }
```

In `src/input.css`, so it reaches all **30** selects in the app at once — only 8 of them carried the
inline `style="color-scheme:dark"`, and that attribute was never the thing that was broken.

### Gotchas

- **`color-scheme` does not colour the popup.** It tells the browser which set of built-in widget
  colours to use; it does not stop an inherited `color` from landing on whatever surface the popup
  ends up painting. Only an explicit `background-color` on the option does.
- **Safari and iOS ignore both properties** on the native sheet. That is fine — that sheet draws its
  own matched pair. The rule is for Chrome, Edge, Firefox and Android.
- **Never set only one of the two.** A `color` without a `background-color` is exactly the bug; a
  `background-color` without a `color` is the same bug waiting for someone to change the control's
  text colour.

### Verified

Measured in the browser against the built stylesheet: an option now computes to `rgb(255,255,255)` on
`rgb(28,28,30)`. The before/after comparison above is the same measurement taken in an iframe with no
stylesheet attached, which is what every option in the app computed to previously.

---

## 60. The meal plan reaches the phone

The client's half of the meal plan is now a screen in the mobile app
(`app/(app)/meal-prep.tsx` in **FitBySuarez-mobile**). Until this, Meal Prep was web-only — not
stale, *absent* — which mattered because the request button is the thing clients were told about.

Nothing was added to this repo's API. The phone calls the same three routes the web does:
`GET /api/my-meal-plan`, `PUT /api/my-meal-plan` (prep choice and swaps), and
`POST /api/my-meal-plan/request`. The gate in §56 does the work for both: a plan the trainer has not
authorised is not *sent*, so there is nothing on the phone to leak it.

### What did get added here: one cases file

`public/meal-item.js` now has a typed twin, `lib/mealItem.ts` on the phone. Two hand-written copies
of "¾ taza" rounding and a half-to-double clamp **will** drift, and the way that drift surfaces is a
client reading 200 g on the laptop and 225 g on the phone for the same plate.

So `scripts/meal-item-cases.json` is read by **both** suites — `scripts/test-meal-items.mjs` here,
`scripts/test-meal-item.ts` there — exactly as `food-scale-cases.json` and `food-state-cases.json`
already are. 50 cases over `parseLine`, `toNumber`, `amountLabel` (rounded and exact), `itemText`,
`roleOf`, `factorsFor` (clamp included), `isAdjusted`, `scaleItem`, `overrideKey` and
`overrideIndex`. A rule changed in one copy and not the other fails on one side or the other.

Writing those cases caught a real bug, which § 61 fixes: `2 scoops whey` used to parse as amount 2,
**no unit**, name `"scoops whey"` — because `scoops` was not a unit FoodScale recognised.

### Gotchas

- **The phone needs both repos checked out side by side.** `scripts/test-meal-item.ts` resolves
  `../FitBySuarez-navbar-dashboard/scripts/meal-item-cases.json`, the same arrangement the other
  mirrored suites use. Renaming this repo's folder breaks the mobile tests, not this one's.
- **`EXPO_PUBLIC_API_BASE_URL`** now overrides the mobile app's hardcoded production URL. It is read
  at build time, so a store build still has the real URL baked in — but it is what lets a dev build
  (or Expo web) talk to `localhost:3030`. Run the server with `CORS_ORIGIN=http://localhost:8081` to
  verify the phone's screens against a local backend.
- A state the schema does not know is stored as `''`, not rejected. Seeding a plate with
  `state: 'crudo'` (instead of `'seco'`) silently produces a food with no badge — which is correct
  behaviour, and a useful reminder that `cleanFoodState` is the only vocabulary the DB accepts.

### Verified

`node scripts/test-meal-items.mjs` — 54 → **65 checks** (the 11 new ones are the shared cases).
Everything else here unchanged and green: food-state **19**, food-scale **49**, macro-week **119**,
routine-twins **53**.

On the phone, driven end to end in Expo web against a local backend as a real client — a three-week,
two-prep plan for someone whose goals (160 g protein) are not the week's (120 g). The targets showed
**her** numbers; `claras de huevo` 200 g came out **265 g** and `salmón` 140 g came out **185 g**,
while `brócoli` and `arroz blanco` did not move; the trainer's typed **185 g** for `pechuga de pollo`
overrode the arithmetic's 200 g. Swapping wrote one swap and the plate read **tilapia · CAMBIADO ·
COCIDO · 225 g**, with week 2 unaffected. A client with no plan saw the request button, and tapping
it put exactly one `meal_plan_requested` notification in the trainer's bell. Full detail in the
mobile repo's README.

---

## 61. A scoop is a unit, because the manufacturer said so

A protein tub and a pre-workout print their macros **per scoop**, and ship the scoop in the tub. That
is not an approximation the app invented — it is the amount the numbers on the label are *for*, as
authoritative as "per 100 g" on a bag of oats. And two scoops is exactly twice it.

FoodScale did not know the word. Half of this already worked by accident and half of it was broken:

| | before | after |
|---|---|---|
| `parseUnit('scoops')` | `count:scoop` ✓ | unchanged |
| `factor(1 scoop → 2 scoops)` | `2` ✓ | unchanged |
| `isRecognisedUnit('scoop')` | **false** | `true` |
| `parseLine('2 scoops whey')` | `{2, '', "scoops whey"}` | `{2, 'scoops', 'whey'}` |
| `parseLeadingAmount('1 scoop Whey Gold')` | `null` → "1 porción" | `{1, 'scoop', 'Whey Gold'}` |
| `factor(1 scoop → 2 medidas)` | **not convertible** | `2` |

The conversion worked because `parseUnit` falls through to `count:<word>` for *any* word it does not
know. What failed was everywhere the app has to **read** the unit out of text, all of which is gated
on `isRecognisedUnit`, which is the strict alias table. So the measure survived once it was stored,
but could never be typed — and the food ended up named "scoops whey".

```js
scoop:   ['scoop', 'scoops', 'medida', 'medidas', 'medidor', 'medidores',
          'cucharada medidora', 'cucharadas medidoras'],
capsule: ['capsula', 'capsulas', 'capsule', 'capsules', 'softgel', 'softgels',
          'pastilla', 'pastillas'],
```

Capsules are there for the same reason: a pre-established dose a manufacturer defined, and fish oil
genuinely carries fat.

### The one-line change that makes the aliases real

Adding aliases alone would have been decorative. `parseUnit` special-cased exactly one non-mass,
non-volume key:

```js
-   if (k === 'serving') return { family: 'count:serving', f: 1, key: 'serving' };
+   if (k) return { family: 'count:' + k, f: 1, key: k };
```

Without it `medida` resolves through the fall-through to `count:medida`, which would never convert
with `count:scoop` — the Spanish word for the thing would be a different unit from the thing. The
replacement is strictly more general and leaves `serving` behaving exactly as before, because it was
the only key that reached that line.

### Gotchas

- **A scoop does not convert to grams, and must not.** Nothing tells the app what a scoop of *this*
  powder weighs — 30 g of whey and 8 g of pre-workout are both "1 scoop". `factor` returns
  `ok: false, reason: 'units'` and the caller asks, which is the same rule `oz → ml` already follows.
  If a client wants grams, the label's gram figure goes in as the serving.
- **Nor to `porción`.** The generic unit is a different counted family on purpose: "1 porción" is the
  app not knowing, "1 scoop" is the label saying.
- **This changes how some existing foods read.** A personal food with no stored serving but a name
  like "1 scoop Whey" now resolves to a *known* base of 1 scoop instead of the generic "1 porción".
  That is the point, and it only affects foods that had no explicit `servingAmount`/`servingUnit` —
  `baseOf` still prefers a stored serving over anything in the name.
- **The server needed no change.** It loads `public/food-scale.js` through `new Function`, so the
  vocabulary is shared by construction rather than by remembering.
- **Unrelated, found while reading `roundAmount`:** its `unitKey.startsWith('count:')` branch is
  dead. `parseUnit` returns `key` *unprefixed* (`'huevo'`, not `'count:huevo'`) — the prefix is only
  on `family`. So counted units get quarter-rounding, not the cook's ladder the comment promises.
  Left alone deliberately: fixing it would move displayed amounts on existing plans (`2 ¾ rebanadas`
  → `2 ⅔ rebanadas`), which is a call for Angel, not a drive-by.

### Verified

`node scripts/test-food-scale.mjs` — 49 → **60 checks**; the 11 new shared cases cover scoop↔scoops,
half a scoop, scoop↔medida, medida↔medidor, capsule↔capsules, and the two that must **refuse**
(scoop→g, scoop→porción). `scripts/test-meal-items.mjs` — 65 → **66**; the stale assertion that
pinned `'1 scoop whey'` as a food called "scoop whey" now pins the opposite.

The phone picked all of it up from the same cases file with no new test written:
`test-food-scale.ts` **66 → 77**. Everything else green on both sides.

End to end against a live server: a personal food saved as *Whey Gold Standard*, **120 kcal / 24 P /
3 C / 1 F for 1 scoop**, came back with `baseOf → { amount: 1, unit: 'scoop', known: true }` — not
the generic porción — and two scoops scaled to exactly **240 / 48 / 6 / 2**.

---

## 62. Nothing about a food is rounded any more

A client could not enter their macros, because the platform kept rewriting what they typed. That is
the whole brief, and it turned out to be five separate roundings, in four files, on both sides of
the wire.

**The rule now:** the app never changes a number a person gave it, and never presents a derived
number as a nicer one. The single exception is binary floating-point noise, which nobody typed.

```js
// FoodScale.clean — the ONLY number-changing left in the food path.
const clean = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    const r = Math.round(n * 1e9) / 1e9;
    return Object.is(r, -0) ? 0 : r;
};
```

`0.1 + 0.2` is `0.30000000000000004` and `24 * 1.33` is `31.919999999999998`. Those digits are an
artefact of how the machine stores a number, not a precision anybody asked for. Cutting them moves
the value by less than a part in a billion. Everything else was deleted.

### What was rounding, and what it did

| Where | Was | Now |
|---|---|---|
| `scaleMacros` | calories to a whole number, macros to 0.1 g | exact |
| `fmtAmount` | 2 decimals | exact |
| `meal-item` `roundAmount` | g to the nearest 5, oz to the quarter, cups snapped to a ladder | **deleted** |
| `app.js` recipe search → `.ri-*` boxes | `Math.round(cal)`, macros to 0.1 g | exact |
| `recipeServingOf` (app.js **and** server.js) | calories whole, macros to 0.1 g | exact |
| `recipeTotals` / `recipeMacros` | macros to whole numbers | exact |
| Mongo `sumMacro` / `recomputeExercise` | `$round: [..., 0]` | `$round: [..., 6]` |

The form one is the complaint. `stepQty` scales from the stored base on every keystroke of the
amount box, so a client who typed **24.56 g** of protein and then touched the quantity got **24.6**
back, from their own form, with no warning. The recipe-search one is the same class and worse: it
writes rounded numbers *into boxes the person then saves*, so the app's tidying becomes their
recipe's data permanently.

### The ladder is gone, the fractions are not

`amountLabel` used to snap a computed amount to "something you can measure" — 5.3 oz was shown as
**5 ¼ oz**. It no longer does. But a glyph is a *spelling* of a value, not a different value, so
they stayed, under two rules:

- **Only when exact.** `¾` appears for 0.75 and nothing else; 0.74 is written `0.74`.
- **Only where a cook would.** Grams, ml, oz, lb, kg and l are written as decimals, because that is
  how a scale reads. Cups, spoons, scoops and counted things may use a fraction.

So `199.5 g` is `199.5 g`, `5.3 oz` is `5.3 oz`, and `0.75 taza` is still `¾ taza`.

### The one that was hiding a bug

`recipeServingOf` rounded calories **per ingredient, on purpose** — there was a comment explaining
why. A day's totals are summed by MongoDB's `$round`, which is *banker's* rounding: `194.5` became
`194`, while the browser's `Math.round` made the recipe card say `195`. Rounding each ingredient
meant no half ever reached the aggregation, so the two could not disagree.

With neither end rounding, the problem it was dodging does not exist. Half of a 389 kcal serving is
**194.5** on the card, **194.5** in the diary entry, and **194.5** in the day's total. The test that
used to assert "a half-calorie serving rounds up once" now asserts they all agree.

`$round` is still there at **6 decimals** rather than 0, because a Mongo pipeline has no other way
to cut float noise out of a `$sum`.

### Gotchas

- **Day totals are no longer whole numbers.** A diary can read `1847.3 kcal`. That is the sum of
  what the client logged; the old whole number was not.
- **`FoodScale` had to move in `server.js`.** `recipeServingOf` (line ~1191) now calls
  `FoodScale.clean`, and the loader sat at line ~6037. It worked only because nothing calls
  `recipeServingOf` during module evaluation — a `const` in its own temporal dead zone. It is now
  defined above its first use.
- **`roundAmount` is deleted, not deprecated**, and the `exact` parameter of `amountLabel` went with
  it: once nothing rounds, "show this one unrounded" has nothing to mean. Four call sites in
  `app.js` and one in the phone's meal-prep screen dropped the flag.
- **Aggregate *goal* displays still round** — the macro calculator's targets (`mc-total-cal` and
  friends) are a different thing: a target the app computed for you, not a number you entered or a
  food you logged. Left alone deliberately.

---

## 63. A manually entered food has to be complete

Every manual form read its macros as `Number(input.value) || 0`. That turns *"I have not filled this
in yet"* into *"this food has no protein"* — silently, and permanently, because the food is then
saved, reused, and taught to the shared library.

**A blank is not a zero. A zero is an answer somebody gave.** So the four macros are required, and a
person who means zero types zero:

```js
missingMacros({ calories: '120', protein: '', carbs: '3', fat: '' })
// → ['Proteína', 'Grasas']
macrosMissingMessage(...)
// → 'Faltan Proteína y Grasas. Escribe 0 donde el alimento no tenga.'
```

Blank, whitespace, non-numeric and negative all count as unanswered; `'0'`, `0` and `'24,5'` (the
decimal comma half the world types) all count as given.

Wired into every place a human types a food's macros: the shared library's **new** and **edit** rows
in Alimentos, a client editing one of **Mis alimentos**, adding a food straight into a **saved
combination**, and the phone's manual add-food form. The sentence names the boxes and tells the
person to type 0 — it never guesses on their behalf.

### Gotchas

- **The message is per-field, not "fill everything in".** A client who left one box empty should not
  have to hunt for which.
- **It validates the raw input value, not the parsed number.** Reading `num('.fa-cal')` first would
  have turned the blank into `0` before the check ever saw it — which is the original bug.
- The guard lives in `FoodScale` rather than in each form, so the web and the phone cannot disagree
  about what "complete" means; 11 shared cases hold both to it.

### Verified

`node scripts/test-food-scale.mjs` — 60 → **76 checks**; mobile's mirror **81 → 94**, from the same
cases file. `test-meal-items` **68**, `test-recipes` **38** (including the half-calorie chain above),
`test-food-admin` **31**, `test-meal-plans` **80**. All green, both repos, plus `tsc` and `eslint`.

Driven in the browser against a live server, in the real Alimentos form. Saving *Prueba Redondeo*
with **Proteína and Grasas left blank** was refused with *"Faltan Proteína y Grasas. Escribe 0 donde
el alimento no tenga."*, and nothing was written. Filling in `24.56` and a typed `0` saved, and came
back from the API as **`p: 24.56, f: 0, unit: "scoop"`** — the decimal intact, the zero recorded as
an answer. Half of 99 kcal measured through the page's own `FoodScale` is **49.5**, not 50.

---

## 64. The starches get their cooked half

§58 paired fourteen animal proteins raw and cooked. It left seven foods marked `seco` with nowhere
to go if a client weighed them after cooking — the starches and vegetables where boiling genuinely
moves the numbers. They are now pairs too, on the same rule: **two looked-up rows, never one row and
a yield factor.**

| raw row | kcal | cooked twin | kcal | fdc |
|---|---|---|---|---|
| Papa / Patata | 77 | **(hervida)** | 86 | 170440 |
| Camote / Batata | 86 | **(hervido)** | 76 | 168484 |
| Plátano verde | 116 | **(hervido)** | 121 | 168216 |
| Plátano maduro | 122 | **(al horno)** | 155 | 169131 |
| Setas / Hongos | 22 | **(cocidos)** | 28 | 169252 |
| Repollo de Bruselas | 43 | **(hervido)** | 36 | 169971 |
| Pollo molido (crudo) | 143 | **(cocido)** | 189 | 171117 |

### The direction is not always the same, which is the point

A boiled potato is **86** kcal/100 g against **77** raw — it goes *up*, because the starch
gelatinises and the flesh gets denser while water leaves. A boiled camote goes the other way, 86 →
**76**. Mushrooms nearly double in density, 22 → **28**, because they are mostly water and most of
it goes.

There is no single "cooking concentrates food" factor that would have produced those three numbers.
That is exactly why each half is its own USDA row rather than an arithmetic guess, and the test now
asserts it: no pair may share a calorie count, because that would mean one half was copied onto the
other instead of looked up.

### Two that are not what you would assume

- **`Plátano maduro (al horno)`, not boiled.** USDA Foundation / SR Legacy has no boiled *ripe*
  plantain — only `green, boiled`. Baked yellow (155 kcal, fdc 169131) is the nearest preparation
  that is actually sourced, and it is named for what it is. Frying is already covered separately by
  `Mariquitas / Plátano chips` and `Papas fritas`.

  A USDA gap is **not** a reason to leave a food out. USDA measures how the United States cooks, and
  most of this app's clients are in Puerto Rico — *amarillos hervidos*, mofongo and pasteles were
  never going to be in it. **339 of this library's 368 rows carry no `fdc` id at all**; they are
  curated, and that has always been fine. Missing here means only that nobody has supplied a number
  for boiled maduros yet, not that one is unavailable in principle.
- **`Pollo molido (cocido)` is not a starch.** It was a gap of my own making — §58 added raw ground
  chicken and never gave it a partner, leaving it the only one of the fifteen cuts without one.

### Gotchas

- **The raw rows were NOT renamed.** Unlike the protein pairs, `Papa / Patata` keeps its plain name
  and carries `state: 'seco'` explicitly; only the twin says so in its name. Renaming would have
  produced `Repollo de Bruselas (orgánico, crudo)`, and the badge already tells the client which is
  which. So in this list a plain name plus an explicit state is as complete as a stated name.
- **Both halves answer the bare search word.** `papa`, `platano`, `hongos` and `brussels sprouts`
  each bring up the pair; only `papa hervida` / `boiled potato` narrows it.
- `Repollo de Bruselas` had no alias row at all before this — both halves have one now.

### Verified

`node scripts/test-food-state.mjs` — 19 → **21 checks**. The two new ones: every starch that changes
when you boil it can be logged either way, and no pair anywhere shares a calorie count. Curated
database still at **0** open seco/cocido questions, now across 368 rows.

Against a live server, the search returns each pair together and correctly stated: `papa` → *Papa /
Patata* **SECO** 77 and *(hervida)* **COCIDO** 86; `platano` → all four plantain rows; `pollo molido`
→ **SECO** 143 and **COCIDO** 189. External results come back blank-state, as they should.

---

## 65. Every food in the platform, in one editable list

Two collections hold user-entered foods, and until now they were never visible in one place:

- **`FoodLibrary`** — the shared library every client's autocomplete reads. The superadmin already
  had full CRUD on it (§ 50).
- **`PersonalFoodLibrary`** — one client's private shelf. **Nobody but that client could see it**,
  and a client who saved *"Mi batido de la noche · 1,200 kcal"* is quietly eating a wrong number
  every day and cannot be expected to spot it.

`GET /api/admin/foods` now returns both, with who entered it and when.

### The shape

```js
{ foods: [...], total, counts: { all, shared, personal }, truncated }
```

It used to answer a bare array. It can't any more: covering two collections means the screen needs
to know how many of each exist in the platform, not just how many are on the page. The client reads
`body.foods || body` so an old cached bundle does not break.

Each row carries `kind: 'shared' | 'personal'`, `createdAt`, `updatedAt`, and `owner` (`null` for
shared, otherwise `{_id, name, email}`).

**The two schemas disagree on one field name** — `FoodLibrary.servingAmount` vs
`PersonalFoodLibrary.servingSize`. That is flattened to `servingAmount` on the way out and
unflattened on save, so one editor drives both and the screen never has to care.

### `?scope=` and `?sort=`

`scope` is `all` (default) / `shared` / `personal`. `sort` is where the feature earns its keep:

| `sort` | what it answers |
|---|---|
| `used` (default) | which wrong numbers are costing the most |
| **`stale`** | **"where did I leave off"** — oldest-edited first, so everything already reviewed sinks |
| `updated` | what I just touched |
| `created` | what clients have been adding |
| `name` | finding one specific thing |

`stale` is the one the dates exist for. Sorting by *most* recently edited shows your own work;
sorting by *least* shows the work left.

### Correcting a private food does not publish it

`PUT` / `DELETE /api/admin/personal-foods/:id`, superadmin only, deliberately separate from the
shared routes. Fixing somebody's private entry must never push it into every other client's
autocomplete — there is a test that asserts exactly that, because it is the kind of thing a
well-meaning refactor would "simplify" into one route.

A new food created from this screen still goes to the **shared** library (`POST /api/food-library`)
— there is no sense in the superadmin adding something to one client's private shelf. If the list
was filtered to *Personales* at the time, the scope widens to *Todos* on success, or the row just
saved would be nowhere on screen.

### Gotchas

- **Personal foods have no `nameNorm`.** The shared library has an accent-stripped indexed field for
  search; the private shelf does not. The same accent-insensitive match is therefore done **in
  memory** for personal rows — otherwise a client's "plátano" would only be findable by someone who
  typed the accent. Fine at this size; it is the reason for `ADMIN_FOOD_LIMIT`.
- **`{ clientId, name }` is uniquely indexed on the shelf.** Renaming one of a client's foods onto
  another of *their* foods is a 409 with a sentence, not a duplicate-key 500.
- **An id from the wrong collection 404s.** Passing a shared food's id to
  `/api/admin/personal-foods/:id` finds nothing and says so, rather than doing something surprising.
- **`cleanServing` was rounding to 2 dp.** It is a typed serving amount, so it now goes through
  `FoodScale.clean` like everything else (§ 62).
- Deleting is still a **real delete**. Nothing already logged changes — a day's foods are copies,
  not references.

### Verified

`node scripts/test-food-admin.mjs` — 31 → **48 checks**. The new ones: a client's private food
appears in the superadmin's list marked `personal` with its owner; `scope=shared` and
`scope=personal` each exclude the other; `sort=stale` really is oldest-edited first; a client and an
ordinary trainer both get 403 on the personal admin routes; the superadmin can correct one; and
**correcting it does not publish it to the shared library**.

Driven in the browser as a superadmin against a live server, with two shared foods and two clients'
private ones. The list showed **Todos 4 · Compartidos 2 · Personales 2**, owner badges reading
*Ana P* and *Luis P*, and both dates per row (*"añadido 8 jul 26 · editado hace 3 d"*). Switching to
*Sin revisar hace más tiempo* reordered to oldest-edited first. Editing Ana's 1,200 kcal shake to
**310 kcal / 28.4 g** saved against her shelf, said *"✓ Corregido en los alimentos de Ana P"*, kept
the decimal, and left the shared library at 2 rows. No horizontal overflow at 375 px.

---

## 66. An email is stored the way it is read

A client created through *Clientes → Añadir cliente* as `Alex@Gmail.com` could never
sign in. Not "had trouble" — could not, ever, and had no way to find out why.

Every route that **looks up** a user normalises first:

| Where | Lookup |
|---|---|
| `POST /api/auth/login` | `User.findOne({ email: email.toLowerCase().trim() })` |
| `POST /api/auth/forgot-password` | `User.findOne({ email: email.toLowerCase() })` |
| `POST /api/auth/update-password` | `.toLowerCase().trim()` |

`POST /api/clients` **wrote** `req.body.email` verbatim, and the form behind it read the
field with a bare `.value` — while the trainer form two lines away already did
`.value.trim().toLowerCase()`. So the stored string kept its capitals, and every lookup
searched for a string that was not there.

What made it nasty rather than merely wrong:

- **Login fails with "credenciales inválidas"**, which reads as a wrong password.
- **Password reset fails silently.** `forgot-password` answers *"Si existe una cuenta con
  ese email, recibirás un enlace"* whether or not the account exists — deliberately, so it
  cannot be used to enumerate addresses. Here that privacy property hides the bug: the
  client is told a mail is coming, and none ever arrives.
- **The duplicate guard missed too**, because it compared raw strings. Creating the same
  person a second time "to fix it" produced a *second* account instead of an error.
- Self-serve signup was never affected — it had normalised inline as `cleanEmail` from the
  start (`/api/signup/checkout`, `/api/signup/athmovil`, `/api/signup/paypal/create`).

### The fix

One helper next to `validatePassword`, used at every write:

```js
const normEmail = (e) => String(e ?? '').toLowerCase().trim();
```

Applied in three places: `POST /api/clients` **before the duplicate check** (so case
variants collide instead of multiplying), `PUT /api/clients/:id` after the `ALLOWED`
copy (`email` is in that allowlist, so an edit carried the same hazard), and
`public/app.js`'s client form, to match the trainer form.

The server fix is the one that matters; the form fix only stops the bad value being sent.

### Was anyone affected?

Checked against production on 2026-11-06: **23 accounts, 0 unreachable, 0 duplicates.**
Nobody had typed a capital. The bug was real and live, but never fired.

### Test

`node scripts/test-email-normalisation.mjs` — 9 checks, needs an isolated server and
database (the header has the command). Verified by reverting the fix: 5 of the 9 fail,
including *"and that client CAN SIGN IN"*, and the duplicate POST returns 200 with a
second account written.


## 67. The blog belongs to the brand, not to every trainer

Five blog routes were guarded with this:

```js
if (req.user.role !== 'trainer' && req.user.role !== 'admin')
    return res.status(403).json({ message: 'Acceso restringido.' });
```

Every trainer passes that check, so every trainer could publish, edit and delete
articles on the public site. The blog is the brand's own voice; authoring it is not
a per-trainer capability.

All five (`GET /api/blog/all`, `POST /api/blog/cover`, `POST /api/blog`,
`PATCH /api/blog/:id`, `DELETE /api/blog/:id`) now run the existing
`requireSuperadmin` middleware. The two public reads are untouched, so the landing
page still works for everyone.

**Gated on the flag, not the email.** `requireSuperadmin` resolves `isSuperadmin`
from the database through `getActor`, not from the JWT — so a token minted before a
permission change cannot carry stale authority, and the rule survives the account
changing its email address. On the cover-upload route the guard was placed *before*
multer, so an unauthorised upload is refused without buffering the file first.

Both front doors were hidden to match: the web nav link is now `hidden` and revealed
by `revealSuperadminNav()` (the same mechanism Entrenadores uses), and on mobile the
Blog row moved inside the `isSuperadmin` block in `perfil.tsx`. The mobile `/blog`
route is a full editor — create, cover upload, PATCH, delete — so leaving the row
visible would have offered trainers an editor that 403s on save.

## 68. The timer had to leave the screen it lived on

The Cronómetro was a *view that owned its own state*, on both platforms. On mobile
`/cronometro` is a pushed screen holding `useState`, so navigating back to check the
next exercise destroyed the count. On web, `initClockModule()` reset the mode to
CLOCK and zeroed the counters **on every open**, so even returning to the section
lost it. A rest timer you cannot look away from is not a rest timer.

The state moved out — `public/rest-timer.js` and `lib/timer.ts` — and the screens
became windows onto it. A floating pill (web: parked on `<body>` so `updateContent()`
cannot take it with the content container; mobile: a sibling of the `Stack`, not a
screen in it) keeps the count visible while the client reads their program, and the
program view can start a rest without navigating at all.

### An anchor, not a counter

This is the part that matters. The old code accumulated elapsed time inside a
`setInterval`. That is wrong in three ways that all bite a phone in a gym:

- a backgrounded tab is throttled to roughly once a minute, and iOS suspends JS
  timers outright when the screen locks, so the count silently falls behind;
- unmounting the view killed the interval and the count with it;
- any tick that never arrives is time lost permanently.

Now the state holds `anchor`, an absolute epoch timestamp, and elapsed time is
*derived*: `accum + (now - anchor)`. The interval only drives repainting, so a
dropped tick costs a frame, never a second. Lock the phone mid-set and the number is
still right, because nothing was ever being counted. The same property is what lets
the web timer survive a page reload — an absolute anchor still means something after
the JS context is gone. Verified: 1.5 s before a reload, 6.3 s after, continuous with
the wall clock.

A found bug while testing: the tick notified subscribers but never repainted the pill,
which is rendered imperatively rather than being a subscriber. The readout froze at
its start value while the timer underneath counted on correctly.

## 69. Interval mode derives the phase instead of advancing it

An interval workout is a round of `exercises` work bouts separated by `activeRestSec`,
followed by `fullRestSec` before the next round, with `totalSec` capping the session
(0 = no cap). Durations move on a 5-second grid; the cap moves in minutes, because
nobody sets a 32-minute-35-second workout.

The phase is **computed from elapsed time**, never stored — the same reasoning as the
anchor. A phase machine that advances on ticks drifts and breaks when the phone
sleeps; arithmetic over an absolute elapsed value cannot:

```
round  = floor(elapsed / roundDuration) + 1
within = elapsed % roundDuration        → walk the segments to find the phase
```

Verified second by second against a 20-second round (5 s work, 5 s short rest,
2 exercises, 5 s round rest): `active#1 → shortRest → active#2 → fullRest → round 2`,
with the round counter incrementing exactly on the boundary. The cap was verified
separately — a 60-second session stopped at exactly 60 s with the completion cue.

Phase changes fire an audible/haptic cue from the *store*, not from a screen: the
client is mid-burpee and is not looking at the phone, which is the entire point.
Completion is detected in the tick for the same reason — the old countdown's alert
lived in the Cronómetro screen, so it was simply missed whenever the client was
anywhere else.

**Presets live on the user, not on the device.** `intervalPresets` is an array on
`UserSchema`, which means a routine saved on the web is there on the phone, and
survives a reinstall. It is user-supplied data that gets stored and served back, so
`PUT /api/me` rebuilds it field by field — a bounded number of presets, a bounded
name, every duration coerced, clamped and snapped to the 5-second grid — rather than
trusting the body. Saving overwrites a preset of the same name instead of piling up
near-identical copies.

The gate before the first interval ("¡HORA DE HACER O MORIR!") is a requested
feature, not a nag: it is the moment the client commits, and it shows them the plan
they are committing to.

**Layout note.** `#clock-module-root` was `overflow: hidden`, which clipped the
panel's lower half — the fifth stepper, the summary and the presets — on short
screens. It is now `overflow-y: auto`, and `fitClockToContainer()` reserves 430px
instead of 120px while the panel is open, scaling the dial down to 0.42 so everything
fits without scrolling.

## 70. The results were saved, but nowhere the client could see it

A client reported not being able to find a way to save their sets. The data was in
fact being saved — `scheduleResultsSave()` has always PATCHed on an 800 ms debounce —
but two things made that both invisible and, in one narrow case, untrue.

**Invisible.** The only feedback was a single `<span id="client-results-indicator">`
in the *"Ejercicios" section header*. Type into exercise 6 of 9 and that span is
scrolled off the top of the modal, and it clears itself after two seconds. From the
client's seat there was no save affordance anywhere near the field they were typing
in, so the rational assumption is that nothing is being saved.

**Untrue, narrowly.** `input` was the only trigger. Type a set and close the day
inside 800 ms and the PATCH never fired. Nothing warned anyone, because from the
app's point of view nothing had happened yet.

Three changes:

- **A per-card chip** next to *Mis resultados*, showing `Guardar` / `Guardando` /
  `Guardado` / `Reintentar` for that exercise. It is deliberately a `<button>`, not a
  label: passive and disabled once saved, but a real control the moment anything is
  unsaved or a save has failed. All three edit paths — the results text, the RPE
  buttons and the completion toggle — mark their own card.
- **Blur commits immediately.** `flushResultsSave()` cancels the debounce and PATCHes
  now, so moving to the next exercise is a save point.
- **A flush when the page is hidden**, using `fetch(..., { keepalive: true })` so the
  request outlives the page. `visibilitychange` is the trigger that matters on iOS;
  `pagehide` is there too, but it is not guaranteed to fire on that platform. The
  listener is detached through `window.__fbsDetachResultsFlush` when the day view is
  replaced, so stale listeners cannot PATCH a workout the client has navigated away
  from.

A manual-save *button* was considered and rejected as the primary fix: sitting next
to a working autosave, it teaches the client that saving is their job and that
anything they did not press is lost. The chip gives the same reassurance and the same
escape hatch without transferring the responsibility.

Worth noting the mobile app already had this right — `hoy.tsx` saves `onBlur` per
exercise and shows a per-card `justSaved` flag. The web was the outlier.

## 71. The day clipboard lived in one tab's memory

A trainer had a client's calendar open in one window and the program builder in
another, and could not copy a day between them. Two separate causes.

**The clipboard was a variable.**

```js
let copiedProgramDayData = null;   // app.js, before
```

Two browser windows are two JavaScript contexts. Copying in one wrote to a
variable the other could never see, and nothing in the UI explained why — the
second window simply kept offering "Copiar" as though nothing had been copied.

It now lives in `localStorage` under `fbs_day_clipboard`, which every same-origin
window shares. The `storage` event fires in the *other* windows when one writes,
so a copy in the calendar window flips the builder window's cells to "Pegar" and
raises the chip immediately, with no refresh. Reads are guarded (private mode and
blocked storage both throw) and entries expire after 12 hours, so yesterday's copy
cannot quietly reappear and get pasted over something.

**The flow was one-way.** `copiedProgramDayData` could only ever be filled from a
program-builder day cell. A client's calendar could *receive* a paste but never
give one — so "build a program out of what actually worked for this client" was
impossible even inside a single window. Each day card in the client calendar now
carries a copy button.

### The mapping is the dangerous part

`workoutToProgramDay()` is the exact inverse of the server's
`programDayToWorkout()`, and two details matter:

- **`instructions` ⇄ `stats`.** The program side and the workout side genuinely
  use different field names for the prescription. Invert it wrongly and you get a
  program whose every exercise has no sets or reps, silently.
- **The client's own data is dropped** — `results`, `rpe`, `isComplete`. A program
  is a template. Copying Stephanie's Monday with her logged numbers attached would
  hand every future client *her* sets as if they were the prescription.

The alternative block is handled separately: it takes `alternative.label` and
`alternative.exercises`, and deliberately carries no warm-up or cooldown, because
those belong to the day rather than to one of its two routines — mirroring
`applyAltFields()` on the server.

Covered by 24 assertions that load the two functions out of the shipped `app.js`
rather than a transcription of them, including that the rendered text contains no
logged results.

**One button, two clipboards.** The same click also writes a readable version of
the day to the *system* clipboard via `navigator.clipboard.writeText()`, so the
one action serves both "paste this into the program builder" and "paste this into
any text field" — which is what the trainer was originally trying to do by hand,
selecting a paragraph with the mouse. The system-clipboard write is best-effort:
a denied permission must not break the structured copy, which is the one that
matters.

### There were three clipboards, not one

The fix above moved the program-day clipboard to `localStorage` and it still did
not work for the trainer, because this app has **three** clipboards and only one
of them had been looked at:

| Clipboard | Was | Could it cross windows? |
|---|---|---|
| `DayClipboard` — a program-builder day | localStorage | yes |
| `copiedWorkoutData` — a day copied from a client's calendar | `sessionStorage` | **never** |
| `copiedMultiDayData` — a multi-day selection with spacing | `sessionStorage` | **never** |

`sessionStorage` is scoped to a single tab by specification. It is not a matter
of the event not firing or the value being stale — a second window cannot read it
at all, ever. So copying with the calendar's own "Copiar" was incapable of
reaching another window no matter what the program-day clipboard did.

All three now share `XStore`, with the same 12-hour expiry. The `storage`
listener has to do slightly more work for the latter two than for `DayClipboard`:
they are mirrored into module-level `let` variables that every call site reads,
so the listener re-reads storage into those variables rather than just repainting.
Repainting alone would have shown "Pegar" over a variable that was still null.

Verified across two real windows: a copy propagates, switching from a single-day
copy to a multi-day selection propagates *and* clears the superseded one, and a
clear propagates. Transitions in both directions, not just the first write.

### The trap that hid all of this

The first fix was correct and deployed, and still appeared to do nothing, because
both of the trainer's windows had been open since before the deploy. A loaded page
keeps its JavaScript; `cache-control: max-age=0` only governs the next *fetch*,
and nothing refetches `app.js` until a reload. Same failure mode as the SETENS
stale-tab bug. **After any change to `app.js`, say so explicitly: the fix is not
live for anyone whose tab predates it.**

### Even then, the selection bar was a fourth story

Three clipboards sharing one storage mechanism still did not make the
checkbox-selection bar work, because *that bar never wrote the clipboard the
other window reads*. It wrote only `fbs_copiedMultiDay`, which nothing outside
the calendar consults, and then called `clearProgramClipboard()` on top of that —
actively erasing the one clipboard the program builder *does* read. Sharing the
storage was necessary and not sufficient: the data was shared, and it was the
wrong data.

Two buttons that look like the same verb have to produce the same artifact. The
rule now is that **every copy path ends with a program day on `DayClipboard`**:

| Copy path | `DayClipboard` | `fbs_copiedMultiDay` | System clipboard |
|---|---|---|---|
| Per-day button on a calendar card | the day | — | the day, as text |
| Selection bar, 1 day selected | the day | — | the day, as text |
| Selection bar, N days selected | the first day | all N, with offsets | all N, as text |

`workoutToProgramDay` and `programDayToText` had to come out of
`window.openClientProfile` to make that possible — they were nested inside it, so
the selection bar could not call them even though it needed exactly their output.
A helper that two features need does not belong inside one of them.

Because a multi-day copy now sets both, the calendar's paste precedence had to be
stated rather than assumed: a program day wins **unless** a real multi-day
selection (`length > 1`) is on the clipboard, in which case the spacing-preserving
paste is plainly what was asked for. One day selected therefore runs the exact
same paste path as the per-day button — same code, not merely similar behaviour.

Only one chip shows, since both describe the same clipboard: the calendar's chip
stands down whenever a program day is on the clipboard, and the program chip
gains a `+N días` suffix. "Terminar" on either now clears *everything*, which it
had to, or the cells stay stuck on "Pegar" over an empty clipboard.

### Copying someone's workout was copying their results

`copySelectedDays` put the raw saved `ClientWorkout` documents on the clipboard —
`results`, `rpe`, `isComplete`, `mood`, `clientNotes` and all. Pasting Emilio's
week onto Chris therefore handed Chris Emilio's logged weights and his completion
checkmarks as if they were the prescription. The per-day button never had this
bug because `workoutToProgramDay` drops those fields on principle: a copy is a
template. `stripClientData` now applies the same rule to the multi-day path,
including inside the `alternative` block, which is easy to forget because it
holds a second, parallel exercise array.

### Deleting days in one window left them on screen in the other

The clipboard was only half of it. "Borrar" writes to the server, so a second
window on the same client went on painting rows that no longer existed — the
delete "didn't work between windows" in exactly the way a copy didn't.

`fbs_cal_changed` is the same localStorage channel used as an event bus rather
than a store: the window that changed something announces `{clientId, dates}`,
and every other window holding **that** client re-reads just those dates and
repaints them through `paintCalendarCellFromWorkout`. A window on a different
client ignores it. Wired into the bulk delete, all three paste paths, and undo.

Two details that are not optional:

- **A nonce.** The `storage` event does not fire when the value written is
  byte-identical to what is already there. Deleting the same dates twice would
  otherwise be silently swallowed the second time.
- **Re-read, don't trust the payload.** The announcement carries only *which*
  dates changed, never what they changed to. The receiving window asks the server.
  A payload carrying the new content would go stale the moment a third window
  touched the same day.

Verified in three real windows: two on the same client, one on another. The copy
propagates for one day and for three (with `+2 días`), "Terminar" clears it
everywhere, a delete announcement repaints in the same-client window, fires
correctly when repeated, and is ignored by the window on the other client.

---

## 72. The iPhone problem was one CSS rule, not thirty layouts

A measurement sheet looked cramped on an iPhone Pro Max, which reads like a
layout bug in that one modal. It was not. Three browser-level rules were hitting
every screen at once, and fixing them per-modal would have meant editing 317
inputs and 25 modals by hand and still missing some.

### The one that was actually visible: iOS zooms on a 14px field

**Mobile Safari zooms the whole page when you focus an input whose font-size is
under 16px.** The app's standard field is `text-sm` — 14px — so every tap on
every field on an iPhone zoomed the page and left it zoomed and scrolled
sideways. That is what "spacing issues" looked like from the user's side: not
one modal drawn wrong, but the layout jumping out from under the thumb.

It is a browser rule, so it gets a browser-level answer: a `max-width: 767px`
layer in `src/input.css` sets form text to 16px. Desktop is deliberately outside
the query and is byte-for-byte unchanged.

### The specificity trap inside the fix

The first version of that rule did nothing for `<select>` and `<textarea>`:

```css
input:not([type="checkbox"])…,   /* 0,5,1 — beats .text-sm */
select,                          /* 0,0,1 — LOSES to .text-sm */
textarea { font-size: 16px; }
```

Each selector in a list carries its **own** specificity. The `input` one won by
accident, because the chain of `:not([type=…])` attribute selectors piled up
weight; the bare element selectors lost to a single Tailwind utility class. Both
now carry `:not([hidden])` purely to clear `.text-sm`. **Against a utility-class
framework, an element selector in a custom layer is never strong enough.**

### 44px, in both directions

Apple's minimum touch target is 44×44pt. The app's standard input was 38px tall,
checkbox labels were 20px, and the close "×" on most modals was **13 to 18px
wide** — width being the half nobody had measured. The same mobile layer sets a
44px floor on inputs, selects, textareas, buttons and checkbox labels.

`.fbs-inline-btn` opts a button out, for the ones that are really text links
inside a sentence.

### Where a 44px button would have been the wrong fix

The floating rest-timer pill is the exception that proves the rule. Four 44px
buttons would make it 290px wide on a 320px phone, and *not obstructing the
workout* is the entire reason the pill exists. So the target grows and the pill
does not: an invisible `::after` box on each button, 44px tall and
`calc(100% + 8px)` wide — the CSS equivalent of React Native's `hitSlop`.

The width is not 44px on purpose. Two 44px-wide boxes over 30px buttons 8px
apart **overlap**, and a tap on the right edge of Pause would land on Reset.
Half the gap each way is the most that is safe. Verified by hit-testing each
button's centre ±18px and confirming no probe lands on a neighbour.

### Bottom sheets and the home indicator

Every modal is `items-end md:items-center` — a bottom sheet on a phone, a centred
dialog on a laptop. That shared shape is itself the selector:

```css
@media (max-width: 767px) {
  .fixed.inset-0.items-end > div { padding-bottom: calc(1.25rem + env(safe-area-inset-bottom, 0px)); }
  .fixed.inset-0.items-end > div.p-6, …p-7, …p-8 { padding: 1.25rem 1.25rem; }
}
```

…so all ~21 sheets are reached without adding a class to each one. Without the
inset, the last button in a sheet sits under the home indicator. And `p-7` is a
fine dialog padding on a laptop and a bad one on a phone: 56px off a 375px
screen before a single field is drawn. Only sheets that asked for generous
padding are pulled back, so the full-bleed photo viewer keeps its own.

### How it was verified

Server-rendered pages need a login, so the 18 page partials and the measurement
modal were rendered in iframes against the **real compiled `output.css`**, and
measured rather than eyeballed: horizontal overflow, every tap target's width
and height, every form control's computed font-size. Clean at 320, 360, 375,
390, 414, 430 and 440px. At 768px the counts jump back to the old numbers, which
is the proof that desktop was left alone.

The audit found one genuine pre-existing overflow: the Biblioteca header's
segmented control plus "Nuevo programa" need ~370px and ran off the right edge
below 375px. It now wraps.

**One thing to remember if you touch that row:** the first fix used `flex-1`,
which made it *worse at every width* — `flex-1` sets `flex-basis: 0`, so the
item's hypothetical size is zero, the row never wraps, and `min-width: auto`
then forces it past the edge. `flex-wrap` with natural widths is what wraps.

### What the 44px rule broke, and the correction

The blanket `button { min-height: 44px; min-width: 44px }` shipped, and Angel
found it two days later: the **Activo** badge in the clients table had turned
into a green coin. The audit above measured *inputs* and tap targets. It never
measured whether a control still looked like itself.

A badge is a `<button>`:

```html
<button class="px-2 inline-flex text-xs leading-5 font-semibold rounded-full …">Activo</button>
```

`min-height` clamps height regardless of specificity, so it beats an explicit
Tailwind `h-6` as surely as it beats no height at all. Measured with the rule on
and off:

| Control | Natural | With the blanket rule |
|---|---|---|
| Status badge | 53×20 | **53×44** — a coin |
| Toggle switch (`w-12 h-6`) | 48×24 | **48×44** — a lozenge twice its height |
| Switch (`h-6 w-11`) | 44×24 | **44×44** |
| Rest preset pill | 41×30 | **44×44** — a circle |
| Icon circle (`w-7 h-7`) | 28×28 | **44×44** |
| Ordinary button | 88×36 | 88×44 ← the only one we wanted |

So five of six controls were damaged to fix the sixth. The correction is one
`:not()`:

```css
button:not(.fbs-inline-btn):not(.rounded-full) { min-height: 44px; min-width: 44px; }
```

`rounded-full` is never a plain button in this app — it is a pill, a switch or
an icon circle, and all three have a deliberate size. They go back to their
original sub-44px targets, which is what they had before this layer existed.

**The lesson is about the test, not the rule.** A blanket selector needs a
before/after measurement of the things it was *not* aimed at. The harness that
caught it is six controls on a page with the real compiled `output.css`,
measuring `getBoundingClientRect()` with the declaration injected and removed —
which also sidesteps viewport emulation that silently fails to apply.

### The second thing it broke: a 1-to-10 scale cannot have ten 44px cells

A client reported the RPE rows a week later. Both of them — the per-exercise
`Esfuerzo (RPE)` grid inside a workout card, and the `RPE — Esfuerzo percibido`
row in the sticky footer — were running off the screen; the footer row
side-scrolled, so 9 and 10, the two values a client picks after a genuinely hard
session, were simply not reachable.

Same cause, same shape of mistake. `git show cd37574^:public/app.js` proves the
RPE markup is byte-identical before and after that commit. Nothing about the
rows changed. The arithmetic is just impossible:

    footer row, 375px phone, modal p-4  ->  343px available
    ten cells at the 44px floor + 9 gaps of 6px  =  494px
    overflow                                      =  151px

Measured in the harness, the last cell's right edge sat at x=522 on a 375px
viewport. The per-exercise row was built correctly — an explicit
`repeat(10, minmax(0,1fr))` grid — and `minmax(0,1fr)` still could not save it,
because `min-width` on the *item* overflows the track. The footer row had
survived on flex-shrink alone (`w-9` is a width, not a floor, so the cells used
to squeeze to ~29px); `min-width` is a floor, so shrinking stopped working.

**The fix: the cell is square at whatever width the row gets.**

| | before the layer | under the 44px floor | now |
|---|---|---|---|
| per-exercise cell | 28x28 (`aspect-ratio:1`) | 44x44, 16px overflow | **28x28** |
| footer cell | 29x36 (`w-9 h-9`) | 44x44, 151px overflow | **31x31** |

The footer cell is *wider* than it was originally designed, because the row's
gap came down from 6px to 4px to match the per-exercise row — on a square cell
every pixel taken off the gaps grows it in both directions at once.

A taller cell was tried first (28x40 / 29x44), on the reasoning that width is
contested but height is free, so the tap target could be clawed back on the one
axis with room. The measurements were fine and it looked wrong: a row of ten
lozenges reads as a column of buttons, not as a rating scale. **The proportion
is part of what makes a 1-to-N scale legible, so it is not spare capacity to
spend on tap targets.** Reverted to square at Angel's call.

The mechanism is a third `:not()` plus a declaration that states the intent,
rather than a growing chain of one-off exclusions:

```css
button:not(.fbs-inline-btn):not(.rounded-full):not(.fbs-scale-btn) {
  min-height: 44px;
  min-width: 44px;
}
.fbs-scale-btn { aspect-ratio: 1; min-height: 0; }  /* width = the grid track */
```

`min-height: 0` is not redundant: these are grid items, and it also has to beat
the 44px floor's sibling rules if a future scale cell is given a height class.
No cell may carry a fixed height (`h-9`, `h-11`) — that wins over
`aspect-ratio` and the square is lost.

`.fbs-scale-btn` goes on both RPE buttons **in four places**, not two: each row
rewrites `className` wholesale when a value is tapped (`app.js` ~20735 and
~20877), so an escape class present only in the initial render re-breaks the row
on the first tap. That is the trap to check for in any control whose active
state is rebuilt by reassigning `className`.

**Why not just remove the boxes,** which was the first instinct: the box *is*
the selected state. On a 1-to-10 traffic-light scale, 1/2/3 are all the same
green, so colour alone cannot say which number is chosen — the filled border is
the only signal. Bare numbers 4px apart are also a worse target than bordered
cells, not a better one. The boxes were never the bug; the floor was.

---

## 73. Deleting your own account

App Store Guideline 5.1.1(v): an app that supports account creation must let
the user delete that account from inside the app. FitBySuárez arguably does not
support account creation — there is no sign-up screen, a trainer creates the
account and emails an invite — but that is an argument you win *after* a
rejection, which costs a review cycle. This was cheaper than the gamble.

`DELETE /api/me`, with **Perfil → Eliminar mi cuenta** on the phone and
**Ajustes → Eliminar mi cuenta** on the web. Both, not just the phone: it is one
account on one backend, and a client who could "delete" on the phone and still
sign in at fitbysuarez.com would be a lie told to a reviewer.

### It is a hard delete, and it has to be

The app already had a deletion: the trainer-side `isDeleted: true`, which hides
a client from a list. That is not what Apple means, and a reviewer who asks
what "deleted" does here has to get the real answer. So the user document goes,
along with every collection keyed to them — workouts, logs, measurements, saved
meals, personal foods, meal-plan assignment, notifications, call sessions — and
their images on Cloudinary, which live outside Mongo and therefore outside any
cascade Mongo could do for us.

The Cloudinary calls are individually wrapped and best-effort **on purpose**. An
orphaned image is a smaller problem than telling someone their account was
deleted when a CDN hiccup stopped it halfway.

### Two things deliberately survive

**Paid invoices.** They record money that really moved. But a `Payment` whose
`clientId` points at nothing renders as a blank row forever, so deletion writes
`clientNameSnapshot` and the payments list falls back to it. The row keeps the
name; the account does not keep the person.

**A departing trainer's work.** Their clients, programs, recipes, meal plans and
groups transfer to the superadmin rather than being destroyed — deleting a
trainer's programs would blank the calendar of every client still following one.
Their own personal record is still deleted. The confirmation dialog says this
in plain Spanish before anything happens, because "delete my account" meaning
"and also hand my clients to someone else" is not something to discover after.

The superadmin cannot delete itself: it owns every program, recipe and meal plan
in the business. Hidden in both UIs and refused by the server, because a UI that
merely hides a control is not a rule.

### The trap: never answer 401 for a wrong password

The endpoint asks for the password again even though the request is already
authenticated — the threat model is an unlocked phone on a gym bench, and this
is the only action in the app that cannot be undone.

The first version answered `401` for a wrong password, which is semantically
defensible and completely wrong here. `apiFetch` on both clients treats **any**
401 as "your session expired": it clears local state and reloads to the sign-in
screen. So mistyping your password while confirming a deletion silently logged
you out instead of saying "Contraseña incorrecta."

It answers `403 { code: 'BAD_PASSWORD' }`. The session is valid; it is the
confirmation that failed. **Before returning 401 from any new endpoint, check
what the client's shared fetch wrapper does with one.**

### How it was verified

A destructive endpoint should not ship unexercised, and production is the only
database the repo is wired to. So: a throwaway `mongod` on its own port and
dbpath, the real `server.js` booted against it, and 33 assertions —

- client path: wrong password rejected and the account survives it; the session
  still usable afterwards; correct password deletes; cookie cleared; every owned
  collection emptied; the invoice kept with its name snapshot; the deleted
  account can no longer sign in
- trainer path: the trainer is gone, their client survives and now belongs to
  the superadmin, their programs and recipes moved with them
- superadmin: refused, still exists
- and the whole web flow clicked through in a real browser at 440px — typo
  first (stays signed in, modal open, error shown), then the real deletion
  (local state cleared, landed on the sign-in page), confirmed in the database

The Cloudinary public ids in the test were fake, which also proved the
best-effort path: the delete completed with every image call failing.

---

## 74. A 5-week routine that imported as 7 days

The import box in the program builder (**Programas → un programa → Importar
rutina**) takes a routine pasted out of ChatGPT or Gemini and turns it into
program days. Angel pasted a real 5-week plan into it and it came out wrong in
four separate ways. Three of them were silent — nothing errored, nothing warned,
you just got the wrong program.

The routine looked like this, which is how these models write by default:

```
### Week 1 -
Day 1: Upper Body (Push Focus)
1. **Incline Dumbbell Bench Press:** 4 sets x 10 reps (Rest: 90 sec)
...
### Week 2 -
Day 1: Upper Body (Push Focus)
```

### Bug 1 — weeks did not exist

`parseRoutineText` only ever recognised `Día N` / `Day N`. The week came from
arithmetic:

```js
const idx = dayNum - 1;
return { weekIndex: Math.floor(idx / 7), daySlot: (idx % 7) + 1 };
```

That works only for a routine numbered 1..35 straight through. This one restarts
at **Day 1** in every week, and a `Week N` heading is the only thing that says
otherwise — so all five "Day 1"s mapped to week 1, day 1, and each overwrote the
last. **35 days imported as 7.** The preview said "35 día(s)" while doing it,
because the preview and the writer both called the same wrong function.

The fix is a week header that sets state rather than creating a day:

```js
const weekHeaderRe = /^\s*#{0,6}\s*\**\s*(?:semana|week)\s*#?\s*(\d+)\s*\**\s*[:\-–—.)]*\s*(.*?)\s*\**\s*$/i;
```

and a `dayNumToSlot` that takes the week when there is one and keeps the old
division when there isn't, so every routine imported before this still reads the
same way:

```js
const dayNumToSlot = (dayNum, weekNum) => {
    const n = Math.max(1, parseInt(dayNum, 10) || 1);
    if (weekNum > 0) return { weekIndex: weekNum - 1, daySlot: ((n - 1) % 7) + 1 };
    const idx = n - 1;
    return { weekIndex: Math.floor(idx / 7), daySlot: (idx % 7) + 1 };
};
```

Two details that cost a test each:

- The week check has to run **before** the H1-title check, or a routine opening
  with `# Semana 1` donates its first week to the program name.
- `### Week 2 - Day 3: Pull` puts both on one line and `### Week 2 -` with the
  day underneath is just as common. The week branch re-runs the day matcher on
  whatever followed it, so both shapes work.

### Bug 2 — the prescription was thrown away, the rest interval kept

Stats were "the first `(...)` in the line". For

```
**Incline Dumbbell Bench Press:** 4 sets x 10 reps (Rest: 90 sec)
```

that is `Rest: 90 sec`. **"4 sets x 10 reps" — the actual prescription — was
dropped**, and every exercise in the program read as a rest interval. Worse, a
line with no parentheses at all (`**Kettlebell Swings:** 30 sec work / 30 sec
rest`) produced no stats whatsoever.

Now the whole remainder is kept, and unwrapped only when it is nothing *but* a
parenthetical — the older `**Name** (4x10, 90s)` style, where the brackets are
packaging rather than content.

### Bug 3 — `Format:` and `Activity:` became exercises

`* **Format:** 4 Rounds Total` parsed into an exercise literally named
"Format". These are notes about the day. There is no day-level note field in the
builder, and adding one the UI never renders would lose the text just as surely
as dropping it — so the note is appended to the day **name**, which is drawn on
the card and can be edited: `HIIT Conditioning · 4 Rounds Total (Rest 90 seconds
between rounds)`. Truncated at 140 characters with an ellipsis.

### Bug 4 (pre-existing) — `4x10` came out as `4x 10`

Found by the regression suite, not by the routine. Stats are split into a shared
prefix and per-exercise parts so a superset line can distribute them:

```js
stats = [prefix, parts[i]].filter(Boolean).join(' ');
```

With one exercise there is nothing to distribute, and taking the text apart could
only damage it: `(4x10, 90s)` came back as `4x 10, 90s`. On a superset it was
worse — `(3x10 / 3x12)` gave `3x 10` and **`3x 3x12`**, because the shared prefix
was prepended to a part that already carried its own count.

So: never split for a single exercise; glue tight when the prefix ends in
digit+`x`; and skip the prefix entirely for a part that already contains its own
`NxM`.

### Verifying it

A 23-assertion suite, written so that **seven of the assertions are the old
behaviour** — days 1..8 still rolling into week 2 by division, the legacy
`(4x10, 90s)` unwrap, superset distribution, H1 titles, Spanish rest and active
rest. Those are the ones that matter: the parser's users are routines already
imported, and a "fix" that re-reads them differently is a regression.

Then end to end against a **throwaway mongod**, never production: paste the
multi-week routine into the real modal, Analizar, check the preview routes to
`Sem 1 · Día 1`, `Sem 1 · Día 3`, `Sem 1 · Día 6`, `Sem 2 · Día 1`,
`Sem 5 · Día 5`, click Importar, then read the program document back and confirm
five weeks exist, weeks 3 and 4 are created empty as padding, the rest day has
`isRest: true` and zero exercises, and no exercise anywhere is called "Format".

---

## 75. Last time's log, as a starting point

The "Última vez · 24 nov" chip under each exercise already showed what the client
logged the previous time they did that movement. It was read-only, which left the
client looking at the exact text they were about to retype by hand into the box
directly below it. Angel's ask: make it tappable, so it fills the box as a template
to edit.

### The scoping was already right, and it is the whole feature

The requirement is that the history is **per client and per exercise**, spanning
every program that client has ever been on — client A must never see client B's log.
`GET /api/exercise-history/:clientId` already does exactly that:

```js
if (!assertOwnership(req, res, req.params.clientId)) return;   // a client may only ask about themselves
const workout = await ClientWorkout.findOne({
    clientId,                                                  // scoped to the person
    date: { $lt: before },                                     // strictly earlier days
    exercises: { $elemMatch: { name: { $regex: /^<name>$/i }, results: { $not: /^\s*$/ } } }
}).sort({ date: -1 }).lean();
```

Keyed on `(clientId, exercise name)`, not on the program or the workout, so it
follows the movement across years of programs. `assertOwnership` 403s a client who
asks about anyone else. No server change was needed — the feature was one click
handler away from already existing.

### Reuse the typing pipeline, don't reimplement it

The web prefill does **not** set `clientExercises[i].results` and call the save
itself. It assigns the textarea's value and dispatches the event:

```js
ta.value = prev;
ta.dispatchEvent(new Event('input', { bubbles: true }));
```

Auto-resize, the per-card save chip (§70), `markDirty` and the 800 ms debounced
PATCH all hang off that one listener. Dispatching it means a prefill saves *exactly*
like a keystroke, and cannot drift from the typing path as that path changes. A
second code path that merely looks equivalent today is a bug with a delay on it.

On mobile the same idea needed a different shape, because `onChange` only sets React
state and `onBlur` commits — and a tap is not a blur. So `saveResult` gained an
explicit override:

```ts
const saveResult = async (idx: number, override?: string) => { ... results: override ?? localResults[idx] ?? '' ... }
```

**Why the override is not optional:** the reuse handler calls `setLocalResults` and
`saveResult` in the same tick. React has not applied the state update yet, so reading
`localResults[idx]` there would persist the text the client had *before* the tap.
Silently, and only on this path.

### The rest of it

- **Overwrite asks, empty just fills.** Replacing text the client typed is
  destructive and has no undo, so it goes through `showConfirm` on web and
  `Alert.alert` with `style: 'destructive'` on mobile. An empty box fills with no
  friction. Tapping when the box already holds that exact text does nothing.
- **"Reutilizar" is printed, not hover-only.** A phone has no hover. An affordance
  that only appears on `:hover` does not exist for most of the people using this.
- **The chip moved on mobile.** It used to be the last thing in the card, *below*
  the RPE row — a control that writes into a field above itself. It now sits directly
  above the box it fills, which is where the web chip already was. Per the design
  guide, web and mobile land together.
- **Dates are formatted by hand**, `'2026-09-03' → '3 sep'`. Not
  `toLocaleDateString`: `new Date('2026-09-03')` parses as UTC midnight and renders
  as 2 sep for anyone west of Greenwich, which is every client this app has.

**Files:** `public/app.js` (the `ex-history-chip` population block inside
`showClientWorkoutDetail`), `app/(app)/(tabs)/hoy.tsx` (`reuseHistory`, `saveResult`,
`ExCard`), `server.js` §`/api/exercise-history/:clientId` — read, unchanged.

---

## 76. The program's description had nowhere to live

Angel asked to be able to edit a program's name and description — "the window
where I type the program's name and description" — after creation, not only
during it.

### What was actually broken

That window already collected a description. Nothing ever did anything with it:

```js
body: JSON.stringify({ name: name, description: "", ... })   // the textarea was never read
```

`handleCreateProgram` hard-coded `description: ""`. The schema has the field, the
`PUT /api/programs/:id` route already assigns it, and **no screen in the product
rendered it** — so a trainer could type a paragraph into that box, press save, and
it was gone with no error and nowhere to notice. The mobile app had the same POST
with the same hard-coded `''`, and not even a field to type into.

So "let me edit it" was really three things: save it, show it, and allow changing
it afterwards.

### One modal, two modes

The create modal became the edit modal, keyed on a single module-level variable:

```js
let programModalEditingId = null;         // null = creating, an id = editing that program
```

`openProgramModal(prog)` sets the title, the save button's label and both field
values; `openProgramModal()` with no argument resets all of it. A second
near-identical dialog was rejected: it is the same two fields either way, and two
copies is two places for them to drift.

**The failure mode to guard is a stale `programModalEditingId`** — leaving it set
after an edit would turn the next *Crear programa* into a silent overwrite of the
program edited before it. Both close paths (`closeProgramModal`, and opening in
create mode) clear it, and that specific sequence — edit, cancel, create — is
worth re-testing by hand after any change here.

### A `<span>` with an id inside a button is a dead click

The first version put the button's label in `<span id="program-modal-save-label">`
so the text could be swapped. The save button stopped working. The global click
delegation resolves its target with:

```js
const target = e.target.closest('a, button, [id], .program-card, ...);
```

`[id]` matches the span, which is *closer* than the button, so `target.id` was
`program-modal-save-label` and never `save-and-add-workouts`. The label is now set
on the button's own `textContent`.

> **Lesson: with `closest()`-based delegation, giving a child an id silently
> reroutes the parent's clicks.** The handler does not throw, nothing logs — the
> button just stops doing anything. Any delegation list containing a bare
> attribute selector like `[id]` makes every id'd descendant a potential
> interceptor.

### Renaming still has a legacy edge (not introduced here)

`client.program` stores the program **name** as a string. The modern link is
`assignedProgram.programId`, and `server.js:7738` only falls back to the name when
there is no id. On production today: **16 of 19 active clients are linked by id, 3
by name only** — a rename orphans those three. The builder's client *count* also
matches on name alone, so it reads 0 for everyone right after a rename until the
page reloads. Both predate this change (the inline rename has always done it), but
a dedicated "Editar información" button makes renaming something trainers will
actually do.

**Files:** `public/app.js` (`openProgramModal` / `closeProgramModal` /
`handleProgramModalSave` / `paintBuilderIdentity`, the card in `renderProgramsList`,
the delegation block), `public/programas_content.html` (modal title id, builder
header), `app/(app)/programas.tsx` in the mobile repo.

---

## 77. The objective that would not stay chosen

**The report.** On `#/client_nutricion`, in *Macros Recomendados*: "it doesn't matter
how many times I click on an objective, the next time I log in it defaults to maintain
calories."

Every pill press worked. The calories changed, the grams changed, the toast said
*Metas aplicadas*. Reload, and **Mantener** was lit again.

### Where the choice was being dropped

The card restores its selection on render, and always had:

```js
const initGoal = ms.goal || 'maintain';     // public/app.js, renderMacroCalculator
```

So the read side was never the problem — `macroSettings.goal` is exactly what paints
the pill. The problem was that nothing ever wrote it. The client's *Aplicar metas*
handler sent three numbers:

```js
body: JSON.stringify({ macroGoals: { goalProtein, goalCarbs, goalFat } })
```

and the server took them with a comment explaining itself:

> Allow clients to persist their own macro gram goals **without overwriting the
> trainer-computed ratios / calorie target / goal type**.

That was a deliberate decision, not an oversight: a client should not be able to
stomp on what their trainer computed. The trouble is that **`goal` is not a value,
it is the selection** — refusing to store it does not protect anything, it just
guarantees the control forgets what you pressed. The grams were saved, the pill that
produced them was not, and `|| 'maintain'` filled in the blank every time.

Three things had to change together, or the fix is invisible:

| Layer | Was | Now |
|---|---|---|
| `renderMacroCalculator` | `onApply({ targetCal, goalProtein, goalFat, goalCarbs })` | also passes `goal` + the three ratios |
| Both client handlers | sent `macroGoals` only | send `macroGoals` **and** `macroSettings` |
| `PUT /api/me` | ignored `macroSettings` entirely | accepts it, field by field, validated |

### A second bug fell out of the same line

`PUT /api/me` ignoring `macroSettings` was not only a client-side problem. A **trainer
looking at their own** macro card hits the same route:

```js
const url = clientId ? `/api/clients/${clientId}` : '/api/me';
```

With `clientId` null — the trainer's own nutrition — the save button sent a complete,
correct `macroSettings` object to a route that silently discarded it and returned 200.
The same forgetting, on the other side of the app, reported by the same sentence:
*"If a client/trainer chooses..."*. One server fix covers both.

### Why validation here is rebuilt, not trusted

This is now user-supplied data that is stored and served back, so it is reassembled
key by key, and **an out-of-range value is dropped rather than clamped** — a bad
payload leaves the stored setting alone instead of inventing a plausible one:

- `goal` must be one of the five literals. `"cut9999"` is ignored.
- The three ratios are accepted **only as a complete, coherent set** summing to 1
  (±0.02). A lone `proteinRatio` would quietly break the invariant every gram target
  is computed from, so a partial set is refused rather than merged.
- `targetCal` must land in 800–10,000; the gram goals in their own sane ranges.

Verified against a throwaway local `mongod`, never production: a bogus goal, ratios of
0.9/0.9/0.9 and a `targetCal` of 999,999 each returned 200 and changed nothing, while
a valid switch to `bulk250` with 35/25/40 persisted intact.

### The mobile half

The phone had no objective picker at all — `progreso.tsx` showed the goal as a
**read-only badge**, so the only way to change it was the web dashboard. Five pills now
sit under *Macros Recomendados*, writing the same `macroSettings` through the same
route.

Two details worth keeping:

- **Maintenance is recomputed from the latest evaluation** with `maintenanceFrom()`,
  the same helper the web card uses, so the two cannot disagree about what "−500"
  means. With no evaluation on file it is backed out of the stored target instead
  (`targetCal − DAILY_DELTA[goal]`), and if even that is impossible the tap is refused
  with an explanation rather than saving a goal whose calories never move.
- **The existing ratios are read and reused**, not reset to 40/30/30. A client whose
  trainer set 35/25/40 keeps that split when they change objective — only the calorie
  delta moves. Confirmed on the device: tapping `+250` on a 35/25/40 profile stored
  `{goal: 'bulk250', 0.35/0.25/0.4, targetCal: 2696}`.

The pills are sized to fit one row on a 375 pt phone: `Mantener` is far wider than the
four numeric labels, and at the first pass the row wrapped 4 + 1, stranding `+500`
stretched across a line of its own.

---

## 78. A request nobody could see

**The report.** "Alex requested a nutrition plan back in Nov, I completely forgot to
assign it to him and now I have no way of assigning it to him because it seems I
already read the notification, so it doesn't show. Also, I'm not able to request it
again signed in as Alex because the button says I already requested it."

Both halves are worth separating, because only one of them was a bug.

### Nothing was lost

The request was never fragile. `POST /api/my-meal-plan/request` writes a durable
`MealPlanAssignment`:

```js
$set: { status: 'requested', requestedAt: new Date(), planId: null, trainerId: ... }
```

Alex's row was still sitting on production, `status: 'requested'`, `requestedAt`
2026-11-08, exactly as written. And the Meal Prep panel already surfaced it: requests
**sort to the top**, the row is drawn with an amber border, the pill reads *"Lo pidió
el 8 nov"*, and the header counter says *"1 esperando por ti"*.

So the client was right to refuse a second request — asking twice changes nothing,
and the endpoint deliberately does not notify twice:

> A client tapping the button again because nothing visibly happened must not fill
> the trainer's bell with the same sentence; the pending request is already there to
> act on.

### What was actually missing

**A reason to look.** The only thing that ever announced the request was a
notification, and a notification is read once and gone. After that the request lived
on a panel two clicks deep, inside a tab of a section, and nothing anywhere else in
the app mentioned it. A request could sit unanswered for a month with every screen
looking perfectly normal — which is exactly what happened.

The fix is a count that outlives the notification:

- `GET /api/meal-plan-requests/count` — scoped through the same
  `mealPlanClientFilter()` the panel uses, so a trainer counts their own clients and
  a superadmin counts everyone. Deliberately a bare count: it is polled.
- A badge on the **sidebar Nutrición entry**, so it is visible from anywhere in the
  app rather than only once you are already in the right place.
- A badge on the **Meal Prep tab**, so inside Nutrición you know which tab to open.
- Painted on login, repainted after every module load, refreshed on the **same 60 s
  timer as the notification bell**, and recomputed when a plan is prepared.

On a failed request the badge is left exactly as it was rather than reset to zero —
a network blip must not quietly tell the trainer that nobody is waiting.

### The id that would have broken the tab

The badges are marked `data-mealprep-badge`, **not** `id="..."`, and that is load
bearing. The global click delegation resolves its target with:

```js
e.target.closest('a, button, [id], .program-card, ...')
```

An id'd `<span>` inside `<button id="tab-mealprep">` wins that `[id]` match, so
clicking the badge — the most natural place to click, being the thing that drew your
eye — would resolve to the span, never match `target.id === 'tab-mealprep'`, and the
tab would silently fail to switch. No error, nothing in the console, just a tab that
does not open for some clicks and does for others.

This is the same trap that bit §76's save button. Verified by clicking the badge
itself, not the button around it.

### Why the client-side button stays spent

Unchanged on purpose. The button reading *"Solicitud enviada"* is telling the truth:
the request is live. Re-enabling it would let a client re-send a request that is
already pending, and the server would ignore it anyway. The missing feedback was on
the trainer's side, and that is where it was added.

---

## 79. The site Google could not describe

**The symptom.** None. That is what made it worth doing. Every public page
returned 200, rendered correctly, and had been live for months — and had no
`<meta name="description">`, no canonical, and no Open Graph tags anywhere.

Two things follow from that, and neither shows up in any check you would
normally run:

1. Google writes the snippet under your search result by scraping whatever text
   it reaches first. On the landing page that is the hero, so the result reads
   as a fragment of marketing copy rather than a description of the product.
2. Every link to `fitbysuarez.com` pasted into WhatsApp, an Instagram DM or
   iMessage renders as a bare grey URL — no title, no image, no summary. For a
   business sold largely through DMs, that is the more expensive of the two.

### What was added

A single block after the `<title>` of each of the four public pages
(`index.html`, `signup.html`, `privacidad.html`, `terminos.html`): description,
canonical, `theme-color`, the `og:` set, and the `twitter:` set.

The preview image is `public/og-image.jpg`, 1200x630 at 96 KB — the brand mark
clipped to a circle on the house black, with the wordmark and the site's own
tagline beside it. Three decisions in it are worth keeping:

- **Absolute URL, always.** `og:image` must be
  `https://fitbysuarez.com/og-image.jpg`, never `/og-image.jpg`. A scraper does
  not resolve a relative path against the page it is reading; it silently
  renders no image at all.
- **`og:image:width` / `height` are declared.** The client reserves the right
  box before the image downloads, so the card does not reflow when it lands.
- **The mark is circle-clipped.** The source icon has its own dark texture baked
  in, so pasting it square onto `#030303` leaves a visible seam. A circle hides
  the edge and reads as a badge rather than a pasted screenshot.

The same pass added `public/sitemap.xml` and `public/robots.txt`. Both URLs
previously returned 200 — serving the 128 KB SPA shell as `text/html`, because
`app.get('*')` sends `index.html` for anything that is not a real file. Search
Console rejects a sitemap that is not XML, and a `robots.txt` made of HTML
parses as "no rules at all". `express.static('public')` is registered far ahead
of the catch-all, so adding the two files was the whole fix.

### The gotcha: a comment that ate the stylesheet

The explanatory comment above the meta block was first written as a
`*`-bordered banner, in the style used throughout this codebase for JS and CSS:

```html
<!-- ── Search + link previews ─────────────────────────────── *
 * og:image must be an ABSOLUTE url -- scrapers do not resolve *
 * relative paths against the page they are reading.           */
```

HTML has no `*/`. The comment never terminated, and **swallowed the rest of
`<head>` — including `<link rel="stylesheet" href="/output.css">`.**

Every signal you would normally trust still looked right. The pages returned
200. `curl` showed every meta tag present in the source. A regex check for
`property="og:title"` passed on all four files. The pages were simply rendering
as unstyled black-on-white text, and nothing but loading one in a browser would
have told you.

Two rules fall out of it:

- An HTML comment ends with `-->` and nothing else.
- It may not contain `--` anywhere inside, so `url -- scrapers` is itself
  invalid even once the terminator is fixed.

And the broader one, which this codebase keeps relearning: **a change to
`<head>` is a visual change.** Status codes and source greps cannot see it.
Load the page and look at it.

Full operational notes, including how to submit to Search Console and what the
remaining gaps are, live in `docs/GO-LIVE-search-console.md`.

---

## 80. The day that anyone could rewrite

A client asked for the ability to log food on a day other than today. It was
already there — a date input in the Nutrición header on the web, a week strip
with back-arrows on the phone — but looking for it turned up something else.

`POST /api/nutrition-logs` takes `clientId` from the **request body** and ran
behind `authenticateToken` alone. Its two siblings both check who is asking:

| Route | Guard |
|---|---|
| `GET /api/nutrition-logs/:clientId` | `assertOwnership` |
| `POST /api/nutrition-logs/food` | `canTouchClient` |
| `POST /api/nutrition-logs/exercise` | `canTouchClient` |
| `POST /api/nutrition-logs` | **none** |

Any signed-in user who knew another client's id could name it and overwrite
that person's whole day — meals, water, exercise, notes. Demonstrated on a
throwaway database before fixing: client *uno*, posting *dos*'s id, got `200`
and replaced the coach's note with a fabricated 9999-calorie meal. They could
not read the day back, because the GET has always been guarded, but silently
destroying or fabricating someone's log is bad enough.

The fix is the same guard the append route already uses:

```js
if (!clientId || !date) return res.status(400).json({ message: 'clientId y date son requeridos.' });
if (!(await canTouchClient(req, clientId))) return res.status(403).json({ message: 'Forbidden' });
```

`canTouchClient`, not `assertOwnership`, because the trainer's copy of a
client's log posts here too. It answers "may you write this client's data" for
clients, trainers and superadmin in one call.

**Why it lasted so long.** Nothing was broken, so nothing drew attention. The
route worked perfectly for every honest caller, and all eight call sites across
both apps send the signed-in user's own id. A missing guard has no symptom —
it is invisible until someone looks for it or abuses it. Routes that take an
owner id from the body are the ones to audit: the id in a URL at least gets
read by anyone skimming the route, while one buried in a destructured body line
reads like just another field.

### The other half: future dates

The two apps disagreed. The phone dims and disables anything after today; the
web input had no `max`, so a client could set it to next March and create a day
that then sat in their history and counted as a real zero-calorie day in the
weekly balance. The web now matches the phone.

`max` alone is not enough. An `<input type="date">` holding a value outside its
range is `:invalid`, but `.value` still hands that value back — the attribute
greys out the picker's calendar, it does not refuse a typed or pasted date. So
the change handler clamps as well, and recomputes "today" rather than reusing
the one captured at init, or a tab left open overnight would be locked out of
the day it is actually on.

Server-side date validation is still absent: `date` is stored as whatever
string arrives. Both clients now agree, so nothing legitimate sends a future
day, but the route would accept one.

---

## 81. When someone else's API retires out from under you

"The internet search for foods is not working." It had two independent
failures stacked on top of each other, which is why nothing came back at all.

**Open Food Facts retired anonymous CGI search.** Both browser copies of
`fetchOffProducts` — web and phone — called
`world.openfoodfacts.org/cgi/search.pl`. It now answers **503** with an HTML
page titled *"Page accessible to users with an Open Food Facts account"*.
`fetchWithTimeout` throws on `!r.ok`, so every search fell straight through to
the fallback.

**USDA FoodData Central was down.** The fallback answers **400 Bad Request /
"Invalid request"** on every endpoint — `/foods/search`, `/foods/list`, even a
single `/food/{id}` — with a valid key that has 3598 of 3600 calls left.
Independent reports put the start around 2026-12-20. Not ours to fix.

So both legs were broken, and the feature could only ever reach
*"No se pudo buscar en internet."*

### The fix, and what changed shape

The replacement is `search.openfoodfacts.org/search` (Search-a-licious), no
account needed. The server had already been migrated; only the two **browser**
copies were left on the dead endpoint. Three differences matter:

| | legacy CGI | Search-a-licious |
|---|---|---|
| results key | `products` | `hits` |
| `brands` | `"Carrefour,Simpl"` | `["xx:carrefour"]` |
| `fields` | ignored | honoured — 102 KB → **5.5 KB** for 20 results |

The `brands` change is the dangerous one: `p.brands?.split(',')` throws on an
array, so it could not be left alone. Entries carry a language prefix that has
to be stripped, or the UI shows *"xx:gourmeat"* under the food's name — which
it was doing in the server-side results, since that migration handled the array
but not the prefix. `offBrandName()` now does both, in one place.

### What this does not fix

A **Sam's Club** item still will not be found. Open Food Facts returns zero
hits for "Sam's Choice" or "Member's Mark" cordon bleu — it is Europe-heavy for
packaged goods. US store brands live in **USDA Branded**, which is the leg that
is down. When USDA recovers, those searches start working with no code change.

The browser's USDA fallback also hard-codes `DEMO_KEY`, on the assumption —
written in the comment above it — that its limits are per client IP so "each
user gets their own quota". They are not: the observed ceiling is **10 requests
an hour** with a **17-hour** `retry-after`, shared. The real key in the server's
env is 3600/hour. Routing that fallback through the server would fix it, and is
the obvious next move once USDA is answering again.

**The lesson.** Two different third parties broke in two different ways inside
one feature, and both were invisible from the inside: the code was correct, the
network calls were well-formed, and the UI reported a generic connection error
that pointed at the user's wifi. Anything that depends on an API you do not own
should be checked against the live endpoint before being believed — the failure
will not be in your code, and it will not announce itself.
