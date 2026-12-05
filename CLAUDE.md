# JPH Housekeeping Reporting App — Project Brief

Owner: JPH Program Director (app administrator)

## Goal
A free-hosted, mobile-friendly web app where housekeeping supervisors log observations with geotagged photos on a map, per Bloc. The app compiles each Bloc's inputs into a PDF report emailed automatically to the client every day at 19:00 (Africa/Casablanca), plus a weekly summary report.

Build and deploy it end to end: create the repo, push code, set up hosting, database, storage, scheduler and email. Ask the admin only for things he must do himself (account sign-ups, passwords, verification codes, API keys).

## Decisions already made
- Organised by Bloc: Blocs 7, 8, 9, 10 for now (admin can add more)
- Each Bloc has its own authorised supervisors and its own report recipients
- Login by username + password
- Reports: email with PDF attached, photos included in the PDF
- Photos: permanent archive in Google Drive (folder per Bloc / date); database stores the Drive link + coordinates
- App keeps a temporary photo copy for 30 days (for building PDFs), then deletes it automatically
- Look: clean, neat, minimal colour, LIGHT theme only (no dark colours). Use the ui-ux-pro-max skill (github.com/nextlevelbuilder/ui-ux-pro-max-skill) for design rules
- Report should be "smart": short written summary at the top, repeat hotspots flagged, warning when a Bloc has no inputs by a set time

## Roles
- Admin: manages Blocs, supervisors, recipients, report times
- Supervisor: logs in, reports only to assigned Blocs
- Recipients: email only, no login

## Features
1. Login
2. Map view of the Bloc with today's observations as pins
3. New observation: phone camera photo, GPS + timestamp captured automatically; supervisor adds area, category (spillage, waste, obstruction, cleanliness OK, …), severity, comment
4. Status follow-up: open / closed, optional "after" photo
5. Daily report 19:00, one PDF per Bloc: summary, counts by category/severity, map snapshot with pins, every photo with coordinates and comment, open items carried over
6. Weekly report: trends, most common issues, time to close, supervisor activity
7. Admin page for Blocs, supervisors, recipients

## Architecture (free tier)
- Front end: GitHub Pages (PWA, installable on phone home screen)
- Database + auth: Supabase
- Temporary photo store: Supabase Storage, 30-day auto-delete
- Archive: Google Drive via service account
- Scheduler / report engine: Supabase scheduled functions or GitHub Actions
- Email: free transactional service (Resend or Brevo)

## Data model
- blocs(id, name)
- users(id, username, full_name, role)
- bloc_supervisors(bloc_id, user_id)
- bloc_recipients(bloc_id, email, name, daily bool, weekly bool)
- observations(id, bloc_id, supervisor_id, created_at, lat, lng, area, category, severity, comment, status, temp_photo_path, drive_link, closing_photo_link)
- reports(id, bloc_id, type daily|weekly, period, pdf_link, sent_at, recipients)

## Still to confirm with the admin
- Sender email address and display name
- Weekly report day and time
- Category and severity lists
- Report language: French, English or both
- Supervisor and recipient lists per Bloc
- (GitHub repo: done)

## Build notes (implementation decisions)
- Defaults in use until the admin changes them in the Admin page: sender "JPH Housekeeping"; weekly report Monday 08:00 covering the previous 7 days; reports in French + English; categories spillage, waste, obstruction, leak, dust, equipment left, cleanliness OK, other; severities low/medium/high/critical; "no input" warning at 14:00.
- Google Drive uses an OAuth refresh token (scope drive.file) instead of a service account: service accounts have no storage quota in a personal Google Drive.
- Usernames are mapped to internal addresses `<username>@jph.local` in Supabase Auth; users are created by the admin via the `admin_create_user` SQL function (no e-mail involved).
- Reports are sent MANUALLY (Admin › Reports › Generate, once daily and once weekly) since 30 Nov 2026; the hourly run only archives, cleans up and sends the no-input warning. Automatic daily/weekly sending returns if `settings.auto_reports` = true (`supabase/auto-reports.sql`).
- Scheduler: GitHub Actions hourly (`.github/workflows/reports.yml`); the script checks the local time in Africa/Casablanca.
- Design system: `design-system/MASTER.md` (from the ui-ux-pro-max skill data).
- Layout: `web/` = PWA front end (GitHub Pages), `supabase/` = SQL, `jobs/` = report engine, `docs/SETUP.md` = setup guide.
- PDF reports use the JESA corporate style (navy #253C8D, blues, wave header, logos). The logo/background files live in the private Supabase bucket `branding` (jesa-logo.png, jesa-logo-small.png, jesagroup-com.png, bg-cover.jpg), not in this public repo; without them the report falls back to text "JESA".
- App interface languages: French, English, Arabic (right-to-left). Reports stay French/English. Categories and severities carry `ar` labels in `settings`.
- Admin › Export: observations for a Bloc/date range/status as Excel (.xlsx, via SheetJS from jsDelivr) or CSV (UTF-8 with BOM, `;` separated).
- Site restriction: each Bloc has a drawn zone (`blocs.zone`, polygon of [lat,lng], drawn in Admin › Blocs, 25 m GPS margin) or a circle (`blocs.geofence_m`, 0 = off). A database trigger refuses supervisor observations outside the zone, without GPS, or with GPS accuracy worse than 100 m; admins are exempt. The app also refuses photos older than 10 minutes and limits manual pin moves to 50 m from the GPS fix. SQL: `supabase/geofence.sql`, then `supabase/zone-polygon.sql`.
- Admins can delete an observation from its detail page (Drive copy kept, app photo copies removed); every deletion is logged in `deleted_observations` (who, when, full copy) and listed in Admin › Reports. SQL: `supabase/delete-log.sql`.
- Drive viewer: Supabase Edge Function `drive-file` (supabase/functions/drive-file) streams Drive files to signed-in ADMINS using the server-side Google key; the app intercepts admin Drive links and opens them in an in-app viewer (images) or downloads (PDF/Word); folders show a file list.
- Google Drive is an admin-only backup: no Drive links in PDF/Word reports or e-mails; in the app Drive links show for admins only.
- Daily e-mail lists the day’s findings in the body (table: area+comment, category, severity, status, time+supervisor); no findings that day → no e-mail (report still archived to Drive, status `no_findings`; re-checked if findings arrive later that day).
- Weekly report includes "Photos of the week" (PDF and Word): up to 48 photos, most severe first, 3 per row with area, date, category, severity, status.
- Reports are produced as PDF and/or Word (.docx, `jobs/lib/docx.mjs`) per `settings.report_formats` (pdf/docx/both); both saved to Drive; e-mail attaches both if under ~9.5 MB, else the Word file follows in a second e-mail.
- Manual reports: Admin › Reports › Generate (Bloc/all, daily/weekly, date, e-mail ticked by default; a manual send ignores the "no findings" rule). Inserts `report_requests`; a trigger calls the GitHub workflow via the Vault token (pg_net); the engine updates the request with links. SQL: `supabase/manual-reports.sql` (needs hourly-trigger.sql first).
- A database trigger keeps at least one active admin (refuses deleting/demoting/deactivating the last one). Publishing the app and re-running the SQL scripts never change users, roles or passwords.
- Statistics page (bottom bar): per Bloc or "All my Blocs", Today / 7 / 30 days — KPIs, median time to close, trend, by category, by severity, top areas, by Bloc; supervisor activity for admins only. Data limited to the user's Blocs by row-level security.
- Passwords: Menu › Change password (current + new ×2, `change_my_password`); login page "Forgot password?" sends a request (`request_password_reset`, never reveals if the username exists, 10-min per user / 30-per-hour limit) shown as a badge in Admin › Users; a password set by an admin (or a new user) is temporary: `must_change_password` forces the user to choose their own at next sign-in. SQL: `supabase/password-reset.sql`.
- Own domain (Dec 2026): the app is at `https://housekeeping.j-maintenance.com` (GitHub Pages custom domain, Cloudflare DNS). The `drive-file`
  Edge Function allows both that origin and the github.io one (`ALLOWED_ORIGINS`); redeploy it in Supabase after changing it. The hub page
  `j-maintenance.com` (repo j-maintenance-home) links to it.
