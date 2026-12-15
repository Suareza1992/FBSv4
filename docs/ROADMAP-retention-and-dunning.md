# Roadmap — client notifications and payment enforcement

Two features Angel asked for on 2026-12-06, written up rather than built, because both
have to land in the build **after** the first App Store submission. The reasons are at
the bottom under "Why not in this build".

Everything below is grounded in what the code actually does today — read
"What already exists" before planning any of it, because a surprising amount is built.

A third deferred feature lives in `docs/ROADMAP-client-transfer.md`: moving a client
from one trainer to another by request. It is ordered **after** both of these.

---

## 1. Payment enforcement — lock the account when the invoice goes unpaid

**The goal.** A client who hasn't paid some days after the due date loses access, and
sees a message telling them to contact their trainer.

### What already exists

Most of it. This is not a new feature; it is an automatic trigger for a manual one.

| Piece | Where | State |
|---|---|---|
| The lock itself | `User.isActive = false` (`server.js:517`) | **Built** |
| Server enforcement | `middleware/auth.js` — a `client` with `isActive: false` gets `403 { code: 'ACCOUNT_INACTIVE' }` on everything outside `INACTIVE_ALLOWED` | **Built** |
| The lock screen | `public/account-inactive.js` — covers the app, ES/EN, shows unpaid invoices with a Pagar button, WhatsApp + email buttons, a "Ya me reactivaron" re-check | **Built** |
| Mid-session lock | A `fetch` wrapper in the same file raises the screen on any `ACCOUNT_INACTIVE` 403, so a client locked while the app is open sees it without reloading | **Built** |
| The trainer's toggle | `PATCH` on the client, `isActive` in the allowed-fields list (`server.js:2593`) | **Built** |
| Gate cache | 15-second TTL (`middleware/auth.js:21`), cleared explicitly on `isActive` change | **Built** |

The message the lock screen already shows is almost word for word what Angel asked for:

> **Tu cuenta está inactiva**
> Comunícate con tu entrenador para recuperar el acceso a la plataforma.

So the work is **not** building a lock. It is deciding when to pull it.

### What's missing

1. **Nothing ever writes `status: 'overdue'`.** The payments table computes it for display
   only — `public/app.js:12239`, `p.status === 'pending' && p.dueDate < today`. The database
   row still says `pending` forever. The two places that *do* write `overdue`
   (`server.js:8718`, `8981`) are cancelled Stripe/PayPal subscriptions, which is a
   separate and arguably wrong use of the status (see **S5** in `PAYMENTS-LAUNCH-AUDIT.md`).
2. **There is no scheduler.** Zero `setInterval`, no `node-cron`, no external cron. Every
   state change in the app today is request-driven. A due-date feature needs something that
   runs when nobody is making a request.
3. **No auto-unlock.** The Stripe and PayPal webhooks mark a Payment `paid`, but nothing
   flips `isActive` back. A client who pays at 11pm would stay locked until the trainer
   notices.
4. **No per-client opt-out.** Cash clients, family, the demo accounts, and Angel's own
   test clients must never be auto-locked.

### Recommended design

**Grace period: 7 days. DECIDED by Angel, 2026-12-06** — he suggested 3–5, asked for a view,
and took 7. The reason to keep it at 7 rather than drift back down later: **most payments here are marked paid by hand.** ATH Móvil has no
self-serve API without a Business account (see the ATH Móvil section of
`PAYMENTS-LAUNCH-AUDIT.md`), and Venmo and cash are the same — the client pays, then the
*trainer* has to open the app and mark it. A 3-day window means a client who paid on time
gets locked out because the trainer was busy for a weekend. That failure is far more
damaging than three extra days of access: it punishes the person who did the right thing,
and it arrives as an accusation. 7 days leaves room for the human step.

Two rules that matter as much as the number:

- **Never lock on a day the trainer can't unlock.** If day 7 lands on a Saturday or Sunday,
  the lock waits for Monday. A locked client whose only instruction is "contact your
  trainer" needs a trainer who is reachable.
- **Warn before you punish.** The lock should never be the first thing the client hears
  about it. Nudges on the due date and at +3 and +5 (see feature 2), each naming the
  amount and the date, then the lock on +7.

Make the number a per-trainer setting defaulting to 7, so it can be tuned without a deploy.

**Opt-out.** A `autoLockOnOverdue` boolean on the client, default **false**. Opt in, not
out — the dangerous default is the one where adding a feature silently locks existing
clients. The trainer turns it on per client, and the Pagos screen should say plainly which
clients it's armed for.

**Auto-unlock.** Any path that marks a Payment `paid` — Stripe webhook, PayPal webhook, the
trainer's manual edit — should re-check whether the client has any other invoice past the
grace period and, if not, set `isActive = true` and call `clearAccountGateCache(clientId)`.
With the 15-second TTL the client's own app recovers on its next poll without a reload;
the lock screen's "Ya me reactivaron" button already handles the impatient case.

**The scheduler.** Simplest thing that works on Railway: a once-a-day job inside the web
process, guarded so two instances can't both run it (a small `JobRun` collection with a
unique index on `{ name, date }` — the second insert throws, the same trick B4 used on the
payment ledger). It would:

1. `pending` invoices with `dueDate < today` → `status: 'overdue'`, so the database agrees
   with what the UI has always displayed.
2. For each client with `autoLockOnOverdue` and an `overdue` invoice past the grace period,
   on a weekday → `isActive = false`, clear the gate cache, and notify the trainer.
3. Queue the client nudges for feature 2.

Fix **S5** first, or at least carve out the cancelled-subscription rows, or a client whose
Stripe subscription was cancelled months ago gets locked by a job reading `overdue` as
"hasn't paid".

**Never auto-lock:** any account with `isSuperadmin`, the App Store demo accounts
(`DEMO-ACCOUNT.md`), and non-client roles. An exclusion list in code, not a flag somebody
has to remember to set.

---

## 2. Client notifications — Duolingo-style, with a real off switch

**The goal, in Angel's words:** invasive enough that the client feels he has to work out,
free enough that he can turn them off at any time.

### What already exists

Essentially nothing reusable, and this is the important finding.

The `Notification` model is **entirely trainer-facing**. `trainerId` is *required*, and
every one of its 22 types is a report *about* a client *to* their trainer —
`workout_completed`, `workout_missed`, `rpe_submitted`, `progress_photos`. There is no
client-directed notification anywhere in the system, and `/api/notifications` is a
pull feed the trainer reads inside the app. Nothing is ever pushed.

On the phone: **no push infrastructure at all.** `expo-notifications` is not a dependency,
there is no notifications plugin in `app.json`, no push entitlement, and zero matches for
`pushToken` in the mobile source.

So feature 2 is three separate builds: a scheduling layer on the server, delivery through
APNs/FCM, and the preference UI. Don't let "Duolingo does it" make it sound small.

### Recommended design

**Keep nudges out of the `Notification` collection.** Adding `clientId`-directed rows to a
model whose `trainerId` is required means either a fake trainerId or a schema change that
touches every existing query and the strict type enum. A separate `ClientNudge` model
stays honest about being a different thing: a message *to* the client, with a scheduled
send time, a delivery state, and a category.

**Categories, each independently switchable** — this is what makes it feel fair rather
than noisy:

| Category | Fires when | Default |
|---|---|---|
| `workout_reminder` | A scheduled workout for today isn't logged by a per-client hour | on |
| `streak_risk` | A streak is about to break (the Duolingo mechanic that actually works) | on |
| `missed_followup` | Yesterday's workout was missed | on |
| `payment_due` | On the due date, then +3 and +5 — the warnings that precede the lock | **always on** |
| `trainer_message` | The trainer wrote a comment or assigned a new program | on |
| `progress_prompt` | Weekly measurements or photos are overdue | off |

`payment_due` is the one exception to "turn off anything", and the switch should be absent
rather than present-and-disabled, so it doesn't read as a bug. Locking someone out after
nudges they had switched off would be indefensible; the lock is the consequence of not
paying, not of not reading.

**The invasive part, done without being hostile.** What makes Duolingo work isn't volume,
it's that the message is specific and arrives when acting on it is still possible.
"Te faltan las piernas de hoy" at the hour the client normally trains beats a 9pm
"¡No olvides entrenar!". Rules worth writing into the scheduler:

- **One per category per day, hard cap three a day.** Everything above that trains people
  to swipe without reading.
- **A quiet window** (default 21:00–08:00 local) that nothing but `payment_due` crosses.
- **Back off on silence.** Three ignored reminders in a row → drop that category to every
  other day. A client who isn't training doesn't need to be told daily; they need their
  trainer to call, which is what `workout_missed` already tells the trainer.
- **Deep-link every nudge** to the thing it's about — the day in the calendar, the invoice,
  the comment. A notification that opens the home screen is a dead end.

**Ask for permission at the right moment.** Not on first launch. After the client completes
their first workout, with one screen explaining what the reminders are for and the
categories listed, then the OS prompt. iOS gives exactly one chance at that prompt; asking
cold on launch is how apps end up permanently denied.

**Technical shape.** `expo-notifications` plus Expo's push service (it brokers APNs and
FCM, so there's no server-side APNs key to rotate). Store `expoPushToken` per
device — an array on the User, not a single field, because a client with a phone and an
iPad will have two, and a stale token must be droppable when Expo reports it invalid.
Local scheduled notifications are *not* enough: the workout-reminder decision needs server
state (was today's workout logged?) that the phone doesn't reliably have.

A **Notificaciones** section in Ajustes on both web and phone, with a per-category switch
and the reminder hour. The web needs it even though the web can't push, because that's
where the preference lives.

---

## Why not in this build

1. **`expo-notifications` is a native module.** Adding it requires a new native build and a
   push entitlement in the provisioning profile — so it cannot ship to an existing
   TestFlight build regardless of how fast the JS is written.
2. **An auto-lock in front of an App Store reviewer is a rejection.** A reviewer who gets
   locked out of the demo account mid-review cannot read Spanish support copy and cannot
   contact a trainer; they file a rejection. Even with the demo accounts excluded, this is
   the wrong feature to introduce in the build that gets reviewed first.
3. **A push-permission prompt changes the review surface.** It needs a stated purpose in
   the listing and the privacy questionnaire. Worth doing deliberately, not bundled into a
   submission that's otherwise ready.
4. **Payment enforcement wants the ledger solid first.** `PAYMENTS-LAUNCH-AUDIT.md` still
   lists S1 (no refund handling — a refunded payment stays `paid` forever) and S5
   (cancelled subscriptions marked `overdue`) as open. An automatic lock reading those
   statuses inherits both bugs, and the symptom is a paying client locked out.

## Order

1. Submit the current build. (Both features stay out of it.)
2. **S5**, then **S1** — the status enum has to mean what the lock will assume.
3. The daily job + `pending` → `overdue` in the database. No locking yet; just make the
   data true and watch it for a couple of weeks.
4. `expo-notifications`, tokens, the Ajustes panel, and the `payment_due` nudges — the
   warnings before there is anything to be warned about.
5. Auto-lock behind `autoLockOnOverdue`, opt-in, one real client first.
6. The retention nudges (`workout_reminder`, `streak_risk`, the rest), once there's a
   delivery path that's been proven on the boring category.
