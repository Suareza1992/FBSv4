# Roadmap — transferring a client between trainers

Angel's rule, stated 2026-12-09:

> Clients should be "property" of one sole trainer whether they're active or inactive.
> In order to switch trainers, we should add a button that "requests" the switch from
> one trainer to another, chosen from a list. Said switch request can be sent or
> requested between trainers.

Written up rather than built: it lands **after** the first App Store submission. The
reasons are at the bottom under "Why not in this build".

Everything below is grounded in what the code does today. Read "What already exists"
first — the ownership half is already correct, and the gap is narrower than it looks.

---

## What already exists

**The ownership model is already what Angel described.** `User.trainerId`
(`server.js:496`) is a single owner, and it is completely independent of whether the
client is active:

| Field | Means | Changes when the client goes inactive? |
|---|---|---|
| `trainerId` | who owns this client | **No** |
| `isActive` | may this client use the app | — |

`accountInactive` is **not a stored field**. It is derived at request time from
`isActive === false` and attached only to the `/api/me` response (`server.js:2041`),
for the "contact your trainer" screen. Querying the database for `accountInactive`
returns `undefined` for every user — a mistake worth not repeating.

On production today: 19 clients, 10 active and 9 inactive, every one of them still
attached to the trainer who owned them. The rule already holds.

**Access control is already strict.** `canTouchClient` (`server.js:647`):

```js
if (req.user.role === 'client') return String(req.user.id) === String(clientId);
if (await isSuperadmin(req)) return true;
if (String(req.user.id) === String(clientId)) return true;
const client = await User.findById(clientId).select('trainerId');
if (!client) return false;
if (client.trainerId == null) return true;          // legacy / unassigned
return String(client.trainerId) === String(req.user.id);
```

A trainer cannot read or write another trainer's client. That is the invariant any
transfer feature has to preserve, and the reason a transfer cannot be a plain
`PATCH` on `trainerId`.

## What's missing

**Correction (2026-12-09): a superadmin transfer already exists.** An earlier draft of
this document said there was no trainer-to-trainer transfer of any kind. That was
wrong, and it matters, because it is most of decision 3 below.

`PUT /api/clients/:id/trainer` (`server.js:2512`, `requireSuperadmin`) does exactly
what Angel described for the superadmin case. The UI is the **"Entrenador asignado"**
dropdown on the client form, revealed by `setupClientTrainerSelect`
(`public/app.js:5442`) only when `loadSession().isSuperadmin`, and only when
**editing** — it is deliberately hidden on create, because a new client is owned by
whoever creates them.

What that route already gets right:

- Rejects a target that is not a real, non-deleted trainer, rather than orphaning the
  client into the `trainerId == null` state that `canTouchClient` treats as shared.
- Notifies the **receiving trainer** — `createNotification` routes by the client's
  `trainerId`, which has already been updated, so the new owner gets it.
- Leaves the client's workouts alone, on purpose: *"workouts belong to the client, not
  the trainer, so they stay put."*

What it does **not** do, and what this feature still has to add:

| Gap | Consequence today |
|---|---|
| Nothing happens to **programs** | The client keeps `assignedProgram.programId` pointing at a program the new trainer cannot open (`canTouchProgram` is ownership-only) |
| The **client** is not notified | They discover the change by noticing a different name |
| **Trainer-to-trainer** requests do not exist | Only the superadmin can move anyone; two trainers cannot arrange it between themselves |
| No **record** of the move | `data.reassignedFrom` is stashed on the notification, which is not an audit trail |

So the work left is the request/accept flow for ordinary trainers, the program copy,
the client notification, and a durable record — not the ownership write itself, which
is built and correct.

**Between ordinary trainers there is still no path at all.** Outside that superadmin
route, `trainerId` is written in exactly one other place after account creation — when
a trainer is **deleted** (`server.js:1680`):

```js
// ── A trainer leaving must not take their clients with them ─────────
// Their people and the work they built are the business's, not theirs
await Promise.all([
    User.updateMany({ trainerId: uid },   { $set: { trainerId: admin._id } }),
    Program.updateMany({ trainerId: uid }, { $set: { trainerId: admin._id } }),
    Recipe.updateMany(...), MealPlan.updateMany(...), MealPlanAssignment.updateMany(...),
    Payment.updateMany(...), Group.updateMany({ createdBy: uid }, ...),
    Notification.deleteMany({ trainerId: uid }),
]);
```

All-or-nothing, to the superadmin, and only reachable by deleting a trainer.

---

## The thing that actually makes this hard

Nine schemas carry a `trainerId`, and they do **not** all mean the same thing:

| Schema | `trainerId` means | Travels with the client? |
|---|---|---|
| `User` | who owns this client | **yes — this is the transfer** |
| `Payment` | who is owed the money | **no** — see below |
| `Notification` | whose feed this belongs in | no; delete or leave |
| `Program` | who authored it (private per trainer) | **the hard one** |
| `MealPlan`, `MealPlanAssignment`, `Recipe` | who authored it | same problem as Program |
| `Exercise` | who added it to the library | no |
| `CallSession` | who was on the call | no |

**Programs are the hard one.** `canTouchProgram` is ownership-only:

```js
if (await isSuperadmin(req)) return true;
return String(program.trainerId || '') === String(req.user.id);
```

A transferred client keeps `assignedProgram.programId` pointing at a program the new
trainer **cannot open or edit**. The client's calendar keeps working — `ClientWorkout`
stores exercises by value (see TECHNICAL.md §75) — but auto-sync now pushes edits made
by a trainer who no longer has the client, and the receiving trainer sees a program
they cannot touch. This is the same by-value/by-reference split that bit the exercise
prune (TECHNICAL.md §21), and it has to be decided, not discovered.

Three options, in order of preference:

1. **Copy the program to the receiving trainer** on acceptance and re-point
   `assignedProgram.programId` at the copy. The old trainer keeps their original;
   the new one owns an editable duplicate. Costs disk, breaks nothing.
2. **Transfer the program** too — wrong when other clients of the original trainer
   are still on it, which `GET /api/programs/:id/assignment-status` can already tell you.
3. **Leave it and grant read access** — needs a new sharing concept in
   `canTouchProgram`. The most code and the most ways to leak.

**DECIDED (Angel, 2026-12-09): option 1 — copy.** On acceptance the program is
duplicated to the receiving trainer and `assignedProgram.programId` is re-pointed at
the copy. The original trainer keeps theirs untouched, so other clients still on it
are unaffected and no `canTouchProgram` check has to change.

Three consequences to build for:

- The copy needs its own `_id`, `trainerId` = receiver, and `weeks` deep-cloned —
  `Program.weeks[].days` is a `Map` of `Mixed`, so a shallow copy shares the day
  objects and an edit by one trainer would appear in the other's program.
- Re-point `assignedProgram` **and** `assignedProgramAlt`. A client can hold two
  programs (gym and at-home); copying only the primary silently strands the second.
- Carry `startDate` and `anchorOffset` across unchanged. They map grid days to real
  dates; a copy that resets them re-anchors the client's whole calendar.

**Payments must not move.** `Payment.trainerId` is who is owed the money. Sweeping
historic invoices to the new trainer rewrites financial history. Past payments stay
with the trainer who earned them; only invoices issued after the transfer belong to
the receiver.

---

## Recommended design

### The request object

A new collection rather than a `Notification` type. The notification enum
(`server.js:886`) is strict and documented as a trap — a type missing from it makes
`Notification.create()` throw a `ValidationError` that `createNotification()` swallows
in its own try/catch, producing **no notification and no error**. More importantly a
notification is a *report*; this needs state, and the only existing request-shaped
notification (`meal_plan_requested`) has none.

```js
const ClientTransferSchema = new mongoose.Schema({
    clientId:     { type: ObjectId, ref: 'User', required: true },
    fromTrainerId:{ type: ObjectId, ref: 'User', required: true },  // current owner
    toTrainerId:  { type: ObjectId, ref: 'User', required: true },  // proposed owner
    requestedBy:  { type: ObjectId, ref: 'User', required: true },  // who clicked
    // 'send'    = the OWNER is handing the client over   -> toTrainer accepts
    // 'request' = a NON-owner is asking to take them     -> fromTrainer accepts
    direction:    { type: String, enum: ['send', 'request'], required: true },
    status:       { type: String, enum: ['pending','accepted','declined','cancelled'], default: 'pending' },
    note:         { type: String, default: '' },
    programAction:{ type: String, enum: ['copy','move','none'], default: 'copy' },
    resolvedBy:   { type: ObjectId, ref: 'User', default: null },
    createdAt:    { type: Date, default: Date.now },
    resolvedAt:   { type: Date, default: null },
});
```

`direction` is what makes one object serve both of Angel's cases — "sent or requested
between trainers" — without two near-identical flows. **Who accepts is always the
other party**, never `requestedBy`.

### Rules

- **Exactly one `pending` request per client.** Enforce with a partial unique index on
  `{ clientId, status: 'pending' }`, not an application check — two trainers clicking
  at once is exactly when this breaks.
- **Only the owner or the superadmin may `send`.** Anyone may `request`.
- **The superadmin may transfer directly** — no request, no acceptance.
  **DECIDED (Angel, 2026-12-09), and already built**: `PUT /api/clients/:id/trainer`.
  Do not rewrite it. Extend it so a direct transfer runs the same tail as an accepted
  request — copy the program, notify the client, write an `accepted` row — so the two
  paths cannot drift and the audit trail covers both.
- **Acceptance is the only thing that writes `trainerId`.** One transactional handler,
  so a failure part-way cannot leave the client owned by nobody.
- **Decline and cancel are terminal.** Re-requesting creates a new row; the history is
  the audit trail.
- **A transfer must survive the client being inactive.** Inactive clients are the most
  likely to be handed over, and `isActive` has nothing to do with ownership.

### Does the client get a say?

**DECIDED (Angel, 2026-12-09): no say, but notify.** The transfer completes on the
receiving trainer's acceptance; the client is told afterwards — "Ahora tu entrenador
es X" — so nobody is surprised by a new name on their programs.

Requiring client consent would let a transfer hang forever on someone who never opens
the app, which is exactly the dormant-client case this feature is most likely to serve.

**Build note — the existing notification collection cannot carry this.** The client
app *does* have a notifications tab (`app/(app)/(tabs)/notificaciones.tsx`) hitting
`GET /api/notifications`, and that route has no `authorizeRoles`, so a client reaches
it. But the scope is:

```js
const notifScope = async (req) => (await isSuperadmin(req)) ? {} : { trainerId: req.user.id };
```

A client therefore sees rows whose `trainerId` equals **their own user id** — which is
never set, because `Notification.trainerId` is the *recipient trainer*
(`server.js:883`, `required: true`). The tab renders, and it is empty by construction.

So "notify the client" is not a one-line `createNotification()` call. Either give
`Notification` an explicit recipient field and widen `notifScope`, or use whatever
client-facing channel the notification stack lands on in
`docs/ROADMAP-retention-and-dunning.md` §2 — which ships before this. Do not assume
the existing collection will deliver it; it will silently deliver nothing.

### Endpoints

```
POST   /api/client-transfers                 { clientId, toTrainerId, direction, note, programAction }
GET    /api/client-transfers?role=incoming   pending rows where I am the one who must accept
GET    /api/client-transfers?role=outgoing   pending rows I created
POST   /api/client-transfers/:id/accept      the ONLY writer of trainerId
POST   /api/client-transfers/:id/decline
POST   /api/client-transfers/:id/cancel      requester only, while pending
GET    /api/trainers/pickable                id + name, for the picker
```

Plus the one that already exists, which the accept handler should call rather than
duplicate:

```
PUT    /api/clients/:id/trainer              superadmin-only direct move (server.js:2512)
```

`GET /api/trainers/pickable` may not even be new — `GET /api/trainers`
(`server.js:2302`) is what `setupClientTrainerSelect` already fetches to fill the
superadmin dropdown. Check its authorization before reusing it for ordinary trainers:
a picker that lists every trainer is fine, but it must not leak anything beyond id and
name. Three trainers exist on production today (Coach Suárez as superadmin, Michael
Rivera, Chris Gonzalez), so a plain `<select>` is the right control — not a search box.

### UI

- **Client profile → a "Transferir cliente" button.** Opens a picker of other trainers
  plus a note field. Owner sees *Transferir a…*; a non-owner sees *Solicitar este
  cliente*. This sits **alongside** the existing superadmin "Entrenador asignado"
  dropdown, which stays as the instant path; consider hiding the new button for the
  superadmin so there are not two controls doing the same job with different
  ceremony. Same dialog, one word different — the same one-modal-two-modes shape used
  for the program editor (TECHNICAL.md §76), **including its failure mode**: a stale
  "editing" id turned the next create into a silent overwrite there, and a stale
  `direction` here would send a transfer the wrong way.
- **A pending transfer shows as a banner on the client's profile**, with Cancel for
  the requester and Accept/Decline for the other party. Model it on the amber
  `renderProgramSyncStatus` banner, which already does exactly this job for unlinked
  clients.
- **Mobile lands in the same release** — `docs/DESIGN-GUIDE.md`: a design change lands
  in both.

---

## Why not in this build

1. **It touches ownership, which is the one thing that must not break.**
   `canTouchClient` is what keeps one trainer's clients invisible to another. A bug
   here does not crash — it quietly shows a trainer somebody else's people, with their
   measurements, photos and payment history.
2. **Nothing in App Review needs it.** The reviewer signs in as Alex and sees Chris's
   roster. A transfer flow is invisible to them.
3. **It is not one button.** New collection, seven endpoints, two screens on each
   platform, a program-ownership decision, and a transactional write.
4. **The decisions above should be Angel's, unhurried.** Three of the four are now
   made (see "Decisions"); the invoice question is still open and changes behaviour,
   not just code.
5. **There is already a working path for the only case that comes up today.** The
   superadmin dropdown moves any client between any two trainers in two clicks. Nobody
   is blocked.

## Order

After submission, and after the payment-overdue lock
(`docs/ROADMAP-retention-and-dunning.md`) — that one has a deadline attached to real
money, this one does not.

The superadmin route existing lowers the urgency further: with three trainers, two of
whom are Angel's own accounts, **Angel can already move any client between any two
trainers himself in two clicks.** The request/accept flow matters when there are
enough trainers that routing every move through the superadmin is a bottleneck, or
when trainers who do not trust each other share a roster. Neither is true yet.

The honest trigger to build this: a fourth trainer who is not Angel, or the first time
a trainer asks for a client they do not own.

## Decisions

Angel, 2026-12-09:

| # | Question | Decision |
|---|---|---|
| 1 | Program on transfer | **Copy** to the receiving trainer, re-point the client at the copy |
| 2 | Does the client get a say | **No** — transfer completes between trainers, client is notified after |
| 3 | Superadmin | **May transfer directly**, no acceptance step — *already built*, see "What's missing" |

### Still open

4. **Invoices.** Does an accepted transfer move *future* invoices to the new trainer,
   or only change who issues new ones from that point? Historic payments never move
   either way — `Payment.trainerId` is who was owed the money, and rewriting it would
   falsify financial history. The open part is narrower than it sounds: it only
   matters for invoices already issued with a future due date at the moment of
   transfer. **Recommendation: leave them with the original trainer** — they billed
   for work already arranged, and the receiver starts clean. Not a blocker; pick it
   when the feature is built.
