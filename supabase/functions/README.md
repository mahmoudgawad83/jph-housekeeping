# Drive viewer (Supabase Edge Function `drive-file`)

Lets administrators open archived photos and reports from the app without signing in to Google.
The Google key stays on the server; supervisors and visitors are refused.

## Install (once, in the Supabase dashboard)
1. **Edge Functions → Deploy a new function → Via Editor**, name it `drive-file`.
2. Replace the sample code with the content of `drive-file/index.ts`, then **Deploy**.
3. **Edge Functions → Secrets**: add `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`
   (the same values as the GitHub secrets).
Keep "Verify JWT" switched on (default): only signed-in users reach the function, and it then checks for an admin.
