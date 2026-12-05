// JPH Housekeeping — Drive viewer (Supabase Edge Function "drive-file").
// Lets ADMINS open archived photos/reports from the app without signing in to Google.
// The Google key stays here on the server (secrets), never in the website.
//
//   GET ?id=<Drive file id>      → the file itself (photo / PDF / Word)
//   GET ?folder=<Drive folder id> → JSON list of the files in that folder
//
// Secrets to set in Supabase (Edge Functions → Secrets):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

// Addresses the app is published at (the custom domain and the original GitHub Pages one).
const ALLOWED_ORIGINS = ['https://housekeeping.j-maintenance.com', 'https://mahmoudgawad83.github.io'];
const corsFor = (req: Request) => {
  const o = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(o) ? o : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Expose-Headers': 'content-disposition, content-type',
    'Vary': 'Origin',
  };
};
const ID = /^[A-Za-z0-9_-]{10,200}$/;

let cachedToken: { value: string; until: number } | null = null;
async function googleToken(): Promise<string> {
  if (cachedToken && cachedToken.until > Date.now() + 60_000) return cachedToken.value;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: Deno.env.get('GOOGLE_CLIENT_ID') ?? '', client_secret: Deno.env.get('GOOGLE_CLIENT_SECRET') ?? '',
      refresh_token: Deno.env.get('GOOGLE_REFRESH_TOKEN') ?? '', grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Google sign-in failed: ${j.error_description || j.error}`);
  cachedToken = { value: j.access_token, until: Date.now() + (j.expires_in ?? 3000) * 1000 };
  return cachedToken.value;
}

Deno.serve(async (req) => {
  const cors = corsFor(req);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    // 1. Who is asking? Must be a signed-in, active ADMIN of the app.
    const jwt = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const { data: u } = await sb.auth.getUser(jwt);
    if (!u?.user) return json({ error: 'Not signed in' }, 401);
    const { data: prof } = await sb.from('profiles').select('role, active').eq('id', u.user.id).single();
    if (!prof || prof.role !== 'admin' || !prof.active) return json({ error: 'Admins only' }, 403);

    const url = new URL(req.url);
    const id = url.searchParams.get('id'), folder = url.searchParams.get('folder');
    const tok = await googleToken();
    const auth = { authorization: `Bearer ${tok}` };

    // 2a. List a folder
    if (folder) {
      if (!ID.test(folder)) return json({ error: 'Bad folder id' }, 400);
      const q = encodeURIComponent(`'${folder}' in parents and trashed = false`);
      const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=folder,name desc&pageSize=500&fields=files(id,name,mimeType,modifiedTime,size)`, { headers: auth });
      const j = await r.json();
      if (!r.ok) return json({ error: j.error?.message || 'Drive error' }, r.status);
      return json({ files: j.files ?? [] });
    }

    // 2b. Send one file
    if (!id || !ID.test(id)) return json({ error: 'Bad file id' }, 400);
    const meta = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=name,mimeType`, { headers: auth });
    const m = await meta.json();
    if (!meta.ok) return json({ error: m.error?.message || 'File not found' }, meta.status);
    const file = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { headers: auth });
    if (!file.ok || !file.body) return json({ error: 'Could not read the file' }, file.status);
    const name = String(m.name || 'file').replace(/[^\w.\- ]+/g, '_');
    return new Response(file.body, { headers: { ...cors, 'content-type': m.mimeType || 'application/octet-stream',
      'content-disposition': `inline; filename="${name}"`, 'cache-control': 'private, max-age=300' } });
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
