-- Replace the GitHub token used by the hourly timer and the app's "Generate report" button.
-- Paste the new token (github_pat_...) between the quotes, then Run in Supabase → SQL Editor.
delete from vault.secrets where name = 'github_dispatch_token';
select vault.create_secret('PASTE-NEW-TOKEN-HERE', 'github_dispatch_token', 'Starts the JPH report workflow');
-- Check after the next :12 — expect 204:
-- select status_code, created from net._http_response order by created desc limit 3;
