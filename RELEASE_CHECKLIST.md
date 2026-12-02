# Release checklist

Work through this top to bottom before deploying. Items marked **DATA** touch
production data and must be done by a person who can restore a backup.

## 1. Before deploying

- [ ] Take a MongoDB backup (Atlas snapshot or `mongodump`) and note how to restore it.
- [ ] `npm test` passes in `track-back` and `track-front` (see below for what each covers).
- [ ] `npx tsc --noEmit` and `npm run build` pass in `track-front`; `npm run typecheck` passes in `mobile`.
- [ ] Review the diff in each repository (`track-back`, `track-front`, `mobile`). Nothing has been committed for you.

## 2. Environment (production)

| Variable | Required | Notes |
|---|---|---|
| `NODE_ENV` | yes | `production` turns on API rate limiting and hides internal error text. |
| `MONGODB_URI` | yes | Use a dedicated production database. |
| `SESSION_SECRET` | yes | At least 32 random characters. Rotating it signs everyone out. |
| `FRONTEND_URL` | yes | Exact web origin allowed by CORS. |
| `TRUST_PROXY` | yes behind a proxy | Number of proxy hops (usually `1`). Without it, rate limits see only the proxy's IP. |
| `CLOUDINARY_CLOUD_NAME` / `_API_KEY` / `_API_SECRET` | yes | All uploads (logos, signatures, stamps, invoices, MCQ screenshots) are stored on Cloudinary; without these, uploads return 503. Backend only. Never put the secret in the web or mobile apps. |
| `CLOUDINARY_FOLDER` | no | Root folder for uploads. Default `portal`. |
| `SEED_SUPERADMIN_USERNAME` / `_EMAIL` / `_PASSWORD` | first start | The password is re-applied from `.env` on every start; remove or rotate it afterwards. |
| `AUTH_RATE_LIMIT_MAX` | no | Login/password attempts per IP per 15 minutes. Default 20. Leave unset in production. |

- [ ] The web app's `VITE_API_URL` points at the production API.
- [ ] The Expo app's API URL (`mobile/src/lib/config.ts` / EAS env) points at the production API.

## 3. Migrations and data checks (**DATA**)

Run these against production only after the backup. All are safe to re-run.

1. **Duplicate emails (read only).**
   `node scripts/report-duplicate-emails.js`
   Resolve every group by hand (rename, deactivate or merge). Email is now stored
   lowercase and new duplicates are refused, but old rows may still clash. A unique
   index on `users.email` is only safe once the report is empty.
2. **Private invoices.**
   `node scripts/migrate-legacy-invoices.js` (dry run), then `--apply` to copy
   files into `private-uploads/invoices`. Add `--remove-legacy` only after checking
   a few downloads. Until files are moved the API still serves them from the old
   location through the authorized download route, and `/uploads/<invoice>` is no
   longer reachable by URL.
   Superseded by step 3 when Cloudinary is configured: new invoices go to Cloudinary.
3. **Images and invoices to Cloudinary.** Run **after** the new web app is live
   (the old web app cannot show absolute Cloudinary logo URLs), from a machine that
   still has the old `uploads/` and `private-uploads/` folders:
   `node scripts/migrate-images-to-cloudinary.js` (dry run), then `--apply`.
   It uploads each file once, updates the record, and never deletes the source.
   Records whose file is already gone are listed as `missing`; re-upload those
   from Settings (the app shows the text logo or "Image unavailable" meanwhile).
4. **User IDs.** New members get the next User ID automatically from the organization's
   prefix (Settings → User IDs; default `ID-` with 4 digits). Existing IDs never change and
   members without one keep none. Each new prefix starts after the highest ID already using it.
   Set each organization's prefix before adding people.
5. **Token versions.** Existing logins keep working. Sessions end when a password
   is changed or reset (by design).
6. **Open MCQ attempts.** Attempts started before this release have no stored
   deadline or paper; they are given both the next time the student opens them,
   and the background job closes any that are long overdue.
7. **CRM and ticket ownership (read only, then `--apply`).**
   `node scripts/audit-tenant-ownership.js` lists every lead, ticket, ticket event,
   task, time entry, saved view, lead source event and notification whose
   organization is missing or disagrees with its people. Records whose owner is
   certain (a ticket from its requester, an event from its ticket, a notification
   from its user) are written with `--apply`; anything else is printed as
   "flagged for manual review" and never changed. Run on 2026-11-05 against
   production: 0 to fix, 0 flagged.
8. **Retire the platform help articles (after the new web app is live).**
   Each organization now writes its own product knowledge under AI Assistant →
   Setup, with its own Gemini key. `node scripts/retire-platform-articles.js`
   lists the platform articles; `--apply` soft-deletes them and removes their
   search chunks. Dry run on 2026-11-05: 23 articles, 31 chunks. A JSON backup
   of all 23 was exported first. Tell each organization admin to add their key
   and knowledge; until they do, their assistant falls back to the platform key
   in `AI_*` and answers "not available" for product questions.

9. **Portal expansion (feature switches, permissions, approvals, progress).** No
   migration script is needed; every new field defaults to today's behaviour:
   - Organizations: every feature switch, including the new `mcq`, reads as on until
     someone turns it off. `leadRotation` starts off.
   - People: each person has exactly the switches ticked on Create/Edit Member (`users.access`:
     6 modules + 19 permissions). People saved before that keep the old rule (role defaults,
     `toolAccess.*`, `revokedAccess`) until an admin saves their switches, so nobody gains or loses
     access on deploy. The Tool Access card and the Organizations → Users & Permissions tab are gone.
   - Current Education is required for students (and admissions) when it is set; older students
     with none can still be edited.
   - Time entries saved before this release have no `status` and count as approved,
     so past totals don't change. New manual entries wait for approval.
   - **Custom roles** now need "Works as" (a built-in role). Read-only check:
     `db.roles.find({ isSystem: { $ne: true }, baseRole: { $exists: false } })` and
     `db.users.find({ role: { $nin: ["superadmin","org_admin","manager","teacher","employee","student","member"] } })`.
     People in the second list were locked out before this release (their role was the
     custom name). Choosing "Works as" on their custom role (Roles & Permissions → edit)
     moves everyone holding it to that built-in role in one step.
   - New collections: `coursetopics`, `lectureattendances`, `studenttopics`, `usersessions`.
   - Organizations get an optional `timezone`. Until an admin saves one, the time zone of the
     organization's oldest attendance session is used, as before.

10. **Own database per organization (Phase 3).** Nothing to migrate: every organization stays in the
    shared database until its admin saves its own MongoDB address (Settings → Database) and a verified,
    approved migration moves it. Sign-in tokens now carry the organization; existing tokens keep working.
    Logins and emails must now be unique across all databases. Set `TENANT_ROUTE_TTL_MS` only in tests.
    The server must be allowed in each organization database's network access list.

11. **Moving an organization to its own database (Phase 4).** Settings → Database → Prepare Preview →
    Start Migration → (live sync, verification) → Approve and Switch; Roll Back reverses it. Needs a
    MongoDB replica set on both sides (Atlas is one) because live sync uses change streams. Run a single
    API instance while a migration runs (it is driven by the instance that started it and resumes after a
    restart). Source records are never deleted. Try it first with a test organization.

12. **Per-organization Gemini and Cloudinary (Phases 5-6).** Nothing to migrate. Organizations without
    their own Gemini key share the platform key within `ASSISTANT_PLATFORM_ORG_HOURLY` requests an hour
    (default 200). An organization's own Cloudinary account (Settings → Image Storage) takes its new uploads;
    existing files stay where they are and keep working. Students can no longer be copied on, assigned to, or
    grouped as agents of tickets (Phase 7); any existing student cc or group membership stays until edited.

13. **Portal-only ticketing.** Nothing to migrate. Tickets are now compulsory for every member: the per-person
    Tickets switch and the organization's Tickets on/off switch are gone (stored values are ignored). A ticket's
    requester is always the signed-in person (no Requester or CC on Create Ticket; CC can still be set on an
    existing ticket). There is no inbound email: tickets are raised only in the portal. Requester emails
    (created, status, reply, priority, closed) need `SMTP_HOST` and `MAIL_FROM`, and set `FRONTEND_URL` so
    they link to the ticket; each event can be switched off in Tickets → Settings → General → Email
    Notifications.

14. **Multiple roles per member (roles that grant permissions).** Nothing to migrate; nobody gains or loses
    access on deploy. New fields: `roles.permissions` (permission keys the role grants), `users.roleIds`
    (custom roles held on top of the main role) and `users.permissionOverrides` (`{ allow, deny }`).
    `users.access` is now the calculated result: main-role defaults ∪ every held role's permissions ∪ allow
    − deny, limited to what the person's built-in role may hold (`utils/roleAccess.js`). It is recalculated
    when a role, an assignment or an override changes, so enforcement (`can()`) is unchanged. People
    without `permissionOverrides` have their current `access` read as exceptions to their main role the first
    time they are recalculated, so the result is identical. "Works as" is now optional: a role without it is
    a permission bundle and can't be someone's main role. A role still held by anyone can't be deleted (409).
    New endpoint `GET /api/roles/catalog`; `POST/PUT /api/roles` accept `permissions`; `PUT /api/users/:id`
    and `POST /api/users` accept `roleIds`, `permissionOverrides` and (edit) `resetPermissions`. Role
    changes are audited as `role_created`, `role_updated` (with the switches that changed) and `role_deleted`,
    assignments as `roles_updated`.

15. **Courses on the Syllabus page; academy section on the admin dashboard.** Nothing to migrate. Admins and
    teachers create and edit courses from Syllabus → New Course / Edit Course; admins archive them (soft delete,
    batches and progress stay). `GET /api/courses/syllabus` now also returns `description` and `duration`.
    New `GET /api/dashboard/academy` (org admins and managers, academies with Lectures on): active and upcoming
    batches with each batch's syllabus completion, average completion, topics awaiting a make-up, and lectures
    this week. Completion is completed topics ÷ (students × the course's syllabus, or the topics taught so far).

16. **Attendance for Member accounts.** Nothing to migrate; no existing member gains access on deploy. The
    Attendance switch (Create/Edit Member → Permissions → Attendance) can now be ticked for a Member account.
    A member who has it gets the Attendance page with Check In / Check Out and their own records, and it is
    their home page. Their check-in is Pending until an org admin approves it: every admin gets an
    "Attendance needs approval" notification, and Attendance → Member Attendance lists the member with their
    check-in and check-out times and Confirm / Decline. The location rule applies to them, and a fingerprint
    punch works when they have a biometric ID. The admin can also mark, correct or delete their record;
    managers and teachers cannot. The policy's auto-approval time does not apply to Member accounts: their
    request stays Pending until an admin decides it. Members are not marked absent automatically at the cutoff, and are not counted in the dashboard
    or team reports. The switch also lets the member read `GET /api/dashboard/personal` and
    `GET /api/organizations/my` (today's status and the location rule).

## 4. After deploying - smoke test (10 minutes)

- [ ] Log in as superadmin, org admin, teacher/manager, student/employee.
- [ ] Employee submits a reimbursement with a PDF; manager approves; admin approves; employee can open the invoice; another employee cannot.
- [ ] Org admin uploads a logo and a signature in Settings; both show after a page refresh and a new sign-in, and the image addresses start with `https://res.cloudinary.com/`.
- [ ] A student of that organization sees the logo; a user of another organization does not. Remove the logo (Settings → Remove, or Organizations → Branding → Remove as Super Admin); everyone sees the default branding again. Open tabs pick up a changed logo when the tab is next brought to the front (at most once a minute).
- [ ] Teacher approves a student's leave; the student cannot approve their own.
- [ ] Check in with and without location restriction enabled.
- [ ] Download a user report and a team report (xlsx and docx).
- [ ] MCQ: create a 10-question test, assign it, take it as a student, confirm the score and (for a manual-publish test) that the result is hidden until published.
- [ ] Open `/api/health` through the load balancer.
- [ ] Super Admin switches a feature off for a test organization; within a minute it leaves that organization's menu and its pages and API answer "turned off". Switch it back on.
- [ ] Org admin turns one switch off for a test employee (Members → Edit → Permissions); the employee loses it without signing out. Create a student without Current Education: refused. The new member gets the next User ID.
- [ ] Employee adds a manual time entry; the manager approves one and rejects one with a reason; approved hours change only for the approved one.
- [ ] Teacher marks a lecture with one student absent; the student's My Progress lists the pending portion; a make-up completes it on the make-up date.
- [ ] Import a small CSV of leads with Check Rows, then Import; with round-robin on, the leads are shared out.
- [ ] Settings → Database: save and test an empty test database; Prepare Preview, Start, wait for Verified, Approve; sign in and add a member; Roll Back. Use a test organization.
- [ ] Settings → Image Storage and AI Assistant → Gemini: save, test, switch off and on; a student can't open another student's ticket.
- [ ] An employee with no switches opens Tickets, pastes a screenshot into Create Ticket, picks an assignee, and gets the "created" email; the agent's reply and status change arrive by email; an internal note does not.

## 5. Known limits to plan for

- Attendance records older than six months are deleted by the daily cleanup job.
- Report and dashboard "absent" counts treat a day as a working day only when at least one attendance record exists for the organization that day. There is no holiday calendar.
- Web end-to-end browser tests are not part of the suite (no browser automation in this environment). The API suites exercise the same flows.
- Lecture attendance and make-ups use the organization's time zone (Settings → Organization Timezone). An organization left on UTC can't mark a lecture "today" until it is that date in UTC, so set each academy's time zone after deploy. It can now be set before any attendance session exists.
- The performance report reads each person's sections one by one; it is capped at 300 people per request.
- The assistant uses `gemini-3.5-flash-lite` unless `AI_MODEL` or the Super Admin's saved model says otherwise. Google retires older models (`gemini-2.5-flash` now answers 404 for new keys); if users see "The assistant's AI model isn't available", clear or update the saved model. The server log line "Assistant request failed" carries Google's own error.
- `META_GRAPH_URL` exists only so tests never call Meta; leave it unset in production.
- `track-front/keystore.jks` was committed in the past. If it is still the signing key of a published app, rotate it and remove it from history; it is now ignored going forward.
