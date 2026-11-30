// Hourly job (GitHub Actions): archive photos to Drive, send "no input" warnings,
// daily + weekly PDF reports, and delete temporary photos older than 30 days.
//
// Usage:  node run.mjs                          normal hourly run
//         node run.mjs --force daily [--date 2026-11-25] [--bloc "Bloc 7"] [--dry-run]
//         node run.mjs --force weekly [--dry-run]
// --dry-run writes PDFs to jobs/out/ and sends / records nothing.
import { createClient } from '@supabase/supabase-js';
import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { zonedParts, startOfDay, addDays, toMinutes, fmtLocal, fmtYmd } from './lib/time.mjs';
import { findHotspots, countBy, dailySummary, weeklyStats, weeklySummary } from './lib/analysis.mjs';
import { makeTr } from './lib/text.mjs';
import { buildDailyPdf, buildWeeklyPdf, prepareBrand } from './lib/pdf.mjs';
import { buildDailyDocx, buildWeeklyDocx } from './lib/docx.mjs';
import { mapSnapshot } from './lib/mapimg.mjs';
import { driveEnabled, folderPath, upload } from './lib/drive.mjs';
import { emailEnabled, sendEmail } from './lib/email.mjs';
import { renderEmail, renderFindings } from './lib/email-html.mjs';

const { values: args } = parseArgs({ options: {
  force: { type: 'string' }, date: { type: 'string' }, bloc: { type: 'string' }, 'dry-run': { type: 'boolean', default: false },
  request: { type: 'string' }, 'no-email': { type: 'boolean', default: false },
} });
const DRY = args['dry-run'];
const NO_EMAIL = args['no-email'];          // manual report from the app: build + archive only
const REQUEST = args.request ? Number(args.request) : null;
const BUCKET = 'photos';
const MAX_ATTACH = 9.5 * 1024 * 1024;

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) { console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY'); process.exit(1); }
const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

const must = ({ data, error }) => { if (error) throw new Error(error.message); return data; };
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ───────── Context ─────────
const settings = must(await sb.from('settings').select('*').eq('id', 1).single());
const TZ = settings.timezone;
const blocs = must(await sb.from('blocs').select('*').eq('active', true).order('id'))
  .filter((b) => !args.bloc || b.name === args.bloc || String(b.id) === args.bloc);
const people = Object.fromEntries(must(await sb.from('profiles').select('id, username, full_name')).map((p) => [p.id, p]));
const person = (id) => people[id]?.full_name || people[id]?.username || '—';
const now = new Date();
const loc = zonedParts(now, TZ);
const today = args.date || loc.ymd;
const nowMin = loc.hh * 60 + loc.mm;
const AUTO_REPORTS = settings.auto_reports === true; // off unless the column exists and is true
const langs = settings.report_language === 'both' ? ['fr', 'en'] : [settings.report_language];
const tr = makeTr(settings.report_language, settings);
const fmtTime = (iso) => fmtLocal(iso, TZ);
const fmtDateTime = (iso) => fmtLocal(iso, TZ, true);
log(`Local time ${loc.ymd} ${loc.hh}:${String(loc.mm).padStart(2, '0')} (${TZ}); drive=${driveEnabled} email=${emailEnabled} dry=${DRY}`);

async function download(path) {
  if (!path) return null;
  const { data, error } = await sb.storage.from(BUCKET).download(path);
  if (error) { log('photo missing', path); return null; }
  return Buffer.from(await data.arrayBuffer());
}
// JESA branding (logos, background) kept in the private "branding" bucket, not in the public repo.
let brandCache = null;
async function loadBrand() {
  if (brandCache) return brandCache;
  const files = { logo: 'jesa-logo.png', logoSmall: 'jesa-logo-small.png', url: 'jesagroup-com.png', bg: 'bg-cover.jpg' };
  brandCache = {};
  for (const [k, f] of Object.entries(files)) {
    const { data, error } = await sb.storage.from('branding').download(f);
    if (!error && data) brandCache[k] = Buffer.from(await data.arrayBuffer());
  }
  brandCache = await prepareBrand(brandCache);
  log(`Branding: ${Object.keys(brandCache).length}/4 file(s) loaded`);
  return brandCache;
}

async function alreadySent(blocId, type, period) {
  // A failed or not-yet-configured send does not count: the next hourly run tries again.
  // A manual test sent before the scheduled time does not count either.
  const { data } = await sb.from('reports').select('id, status, sent_at').eq('bloc_id', blocId).eq('type', type).eq('period', period).maybeSingle();
  if (!data || ['error', 'email_not_configured'].includes(data.status)) return false;
  if (data.status === 'no_findings' && type === 'daily') {
    const { count } = await obsQuery(blocId).select('id', { count: 'exact', head: true }).gte('created_at', startOfDay(period, TZ).toISOString()).lt('created_at', startOfDay(addDays(period, 1), TZ).toISOString());
    if (count) return false; // findings arrived after the evening check: send now
  }
  const due = { daily: settings.daily_time, weekly: settings.weekly_time }[type];
  if (due) { const p = zonedParts(new Date(data.sent_at), TZ); if (p.ymd === today && p.hh * 60 + p.mm < toMinutes(due)) return false; }
  return true;
}
async function record(row) {
  if (DRY) return;
  let res = await sb.from('reports').upsert(row, { onConflict: 'bloc_id,type,period' });
  if (res.error && /docx_link/.test(res.error.message)) { // database not yet updated for Word links
    const { docx_link, ...rest } = row; res = await sb.from('reports').upsert(rest, { onConflict: 'bloc_id,type,period' });
  }
  must(res);
}
const obsQuery = (blocId) => sb.from('observations').select('*').eq('bloc_id', blocId);

// ───────── 1. Archive photos to Google Drive ─────────
async function archive() {
  if (!driveEnabled || DRY) return;
  const pending = must(await sb.from('observations').select('*').not('temp_photo_path', 'is', null).is('drive_link', null).order('created_at').limit(150));
  const closing = must(await sb.from('observations').select('*').not('closing_temp_path', 'is', null).is('closing_photo_link', null).limit(150));
  const blocById = Object.fromEntries(must(await sb.from('blocs').select('id, name')).map((b) => [b.id, b.name]));
  const save = async (o, path, field, suffix) => {
    const buf = await download(path); if (!buf) return;
    const p = zonedParts(new Date(o.created_at), TZ);
    const folder = await folderPath([blocById[o.bloc_id] || `Bloc ${o.bloc_id}`, p.ymd]);
    const safeArea = (o.area || o.category).replace(/[^\p{L}\p{N} _-]/gu, '').slice(0, 40).trim();
    const name = `${p.ymd}_${String(p.hh).padStart(2, '0')}${String(p.mm).padStart(2, '0')}_${safeArea}_${o.id.slice(0, 8)}${suffix}.jpg`;
    const desc = `Bloc: ${blocById[o.bloc_id]}\nArea: ${o.area}\nCategory: ${o.category}\nSeverity: ${o.severity}\nGPS: ${o.lat}, ${o.lng}\nBy: ${person(o.supervisor_id)}\nTime: ${o.created_at}\nComment: ${o.comment}`;
    const link = await upload(buf, name, 'image/jpeg', folder, desc);
    must(await sb.from('observations').update({ [field]: link }).eq('id', o.id));
  };
  let n = 0;
  for (const o of pending) { try { await save(o, o.temp_photo_path, 'drive_link', ''); n++; } catch (e) { log('archive failed', o.id, e.message); } }
  for (const o of closing) { try { await save(o, o.closing_temp_path, 'closing_photo_link', '_after'); n++; } catch (e) { log('archive failed', o.id, e.message); } }
  log(`Archived ${n} photo(s) to Drive`);
  await publishDriveLinks(Object.values(blocById));
}

// Saves the Drive folder links (main folder + one per Bloc) as branding/drive.json, so the Admin page can open them.
async function publishDriveLinks(blocNames) {
  try {
    const url = (id) => `https://drive.google.com/drive/folders/${id}`;
    const links = { root: url(await folderPath([])), blocs: {}, updated: new Date().toISOString() };
    for (const name of blocNames) links.blocs[name] = url(await folderPath([name]));
    await sb.storage.updateBucket('branding', { public: false, allowedMimeTypes: ['image/png', 'image/jpeg', 'application/json'], fileSizeLimit: 5242880 });
    const { error } = await sb.storage.from('branding').upload('drive.json', Buffer.from(JSON.stringify(links)), { contentType: 'application/json', upsert: true });
    if (error) throw error;
  } catch (e) { log('Drive links not saved:', e.message); }
}

// ───────── 2. Daily report ─────────
async function dailyData(bloc, ymd) {
  const start = startOfDay(ymd, TZ).toISOString(), end = startOfDay(addDays(ymd, 1), TZ).toISOString();
  const winStart = startOfDay(addDays(ymd, -(settings.hotspot_days - 1)), TZ).toISOString();
  const todayObs = must(await obsQuery(bloc.id).gte('created_at', start).lt('created_at', end).order('created_at'));
  const carried = must(await obsQuery(bloc.id).eq('status', 'open').lt('created_at', start).order('created_at'));
  const window = must(await obsQuery(bloc.id).gte('created_at', winStart).lt('created_at', end));
  const { count: closedToday } = await obsQuery(bloc.id).select('id', { count: 'exact', head: true }).gte('closed_at', start).lt('closed_at', end);
  todayObs.forEach((o, i) => (o.n = i + 1));
  carried.forEach((o) => (o.ageDays = Math.floor((new Date(end) - new Date(o.created_at)) / 86400000)));
  const hotspots = findHotspots(todayObs, window, { radius: settings.hotspot_radius_m, min: settings.hotspot_min });
  const d = {
    today: todayObs, carried, hotspots, closedToday: closedToday || 0,
    supervisors: [...new Set(todayObs.map((o) => o.supervisor_id))],
    noInput: todayObs.length === 0,
    byCategory: countBy(todayObs, 'category'), bySeverity: countBy(todayObs, 'severity'),
  };
  d.mapImg = await mapSnapshot(todayObs.map((o) => ({ lat: o.lat, lng: o.lng, label: String(o.n), severity: o.severity, status: o.status })),
    { lat: bloc.center_lat, lng: bloc.center_lng, zoom: bloc.zoom }).catch((e) => { log('map failed', e.message); return null; });
  return d;
}

const emailHtml = (title, sub, paragraphs, extra = '') => renderEmail(tr, title, sub, paragraphs, extra);
const findingsHtml = (d) => renderFindings(tr, d, fmtTime, person);

async function deliver({ bloc, type, period, subject, title, sub, paragraphs, build, buildDocx, recipients, emailExtra = '', skipEmail = '' }) {
  const formats = settings.report_formats || 'both';
  const wantPdf = formats !== 'docx', wantDocx = formats !== 'pdf';
  const base = `${bloc.name.replace(/\s+/g, '_')}_${type}_${period}`;
  let pdf = null, docx = null;
  if (wantPdf) { pdf = await build({ px: 900, q: 70 }); if (pdf.length > MAX_ATTACH) pdf = await build({ px: 600, q: 55 }); }
  if (wantDocx) { try { docx = await buildDocx(); } catch (e) { log('Word build failed', e.message); if (!pdf) throw e; } }
  if (DRY) {
    await fs.mkdir('out', { recursive: true });
    if (pdf) await fs.writeFile(`out/${base}.pdf`, pdf);
    if (docx) await fs.writeFile(`out/${base}.docx`, docx);
    log('wrote', base, pdf ? `pdf ${(pdf.length / 1024).toFixed(0)} KB` : '', docx ? `docx ${(docx.length / 1024).toFixed(0)} KB` : '');
    return { bloc: bloc.name, status: 'dry-run' };
  }
  let pdfLink = null, docxLink = null;
  if (driveEnabled) {
    const folder = await folderPath([bloc.name, 'Reports']).catch((e) => { log('Drive folder failed', e.message); return null; });
    if (folder && pdf) { try { pdfLink = await upload(pdf, `${base}.pdf`, 'application/pdf', folder); } catch (e) { log('PDF upload failed', e.message); } }
    if (folder && docx) { try { docxLink = await upload(docx, `${base}.docx`, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', folder); } catch (e) { log('Word upload failed', e.message); } }
  }
  if (NO_EMAIL) {
    log(`${type} ${bloc.name} ${period}: generated (not e-mailed)`);
    return { bloc: bloc.name, status: 'generated', pdf_link: pdfLink, docx_link: docxLink };
  }
  const to = recipients.map((r) => ({ email: r.email, name: r.name }));
  let status = 'sent', note = '';
  if (skipEmail) { status = skipEmail; } // e.g. no findings today: report archived, no e-mail
  else if (!to.length) { status = 'no_recipients'; }
  else if (!emailEnabled) { status = 'email_not_configured'; }
  else {
    // Attach both files when they fit; otherwise the PDF first and the Word file in a second e-mail. No Drive links.
    const attachments = [];
    let size = 0, wordSeparately = false;
    const notes = [];
    if (pdf && pdf.length <= MAX_ATTACH) { attachments.push({ filename: `${base}.pdf`, content: pdf }); size += pdf.length; }
    if (pdf && pdf.length > MAX_ATTACH) notes.push(tr('pdfTooBig'));
    if (docx) {
      if (size + docx.length <= MAX_ATTACH) attachments.push({ filename: `${base}.docx`, content: docx });
      else if (docx.length <= MAX_ATTACH) { wordSeparately = true; notes.push(tr('wordFollows')); }
      else notes.push(tr('wordTooBig'));
    }
    note = notes.join(' ');
    try {
      await sendEmail({ to, subject, senderName: settings.sender_name, html: emailHtml(title, sub, [...paragraphs, ...notes], emailExtra), attachments });
      if (wordSeparately) await sendEmail({ to, subject: `${subject} (Word)`, senderName: settings.sender_name, html: emailHtml(title, sub, [tr('emailIntro')]), attachments: [{ filename: `${base}.docx`, content: docx }] });
    } catch (err) { status = 'error'; note = err.message.slice(0, 500); log('email failed', err.message); }
  }
  await record({ bloc_id: bloc.id, type, period, pdf_link: pdfLink, docx_link: docxLink, recipients: to.map((x) => x.email), status, note, sent_at: new Date().toISOString() });
  log(`${type} ${bloc.name} ${period}: ${status}${status === 'sent' ? ` → ${to.length} recipient(s)` : ''}`);
  if (status === 'error') throw new Error(note);
  return { bloc: bloc.name, status, pdf_link: pdfLink, docx_link: docxLink };
}

async function sendDaily(bloc, ymd) {
  const d = await dailyData(bloc, ymd);
  const trs = langs.map((l) => { const t = makeTr(l, settings); t.summaryDaily = dailySummary(d, t); return t; });
  const photos = new Map();
  for (const o of [...d.today, ...d.carried]) for (const p of [o.temp_photo_path, o.closing_temp_path]) if (p) photos.set(p, await download(p));
  const ctx = { tr, trs, bloc, settings, photos, person, fmtTime, fmtDateTime, brand: await loadBrand(),
    ymdLabel: fmtYmd(ymd), generatedLabel: `${tr('generated')} ${fmtDateTime(new Date())}` };
  const recipients = must(await sb.from('bloc_recipients').select('*').eq('bloc_id', bloc.id).eq('daily', true));
  return deliver({ bloc, type: 'daily', period: ymd, recipients, buildDocx: () => buildDailyDocx(d, ctx),
    // No findings → no e-mail, but only for the automatic evening run: a report asked for by hand is always sent.
    emailExtra: findingsHtml(d), skipEmail: d.today.length || args.force ? '' : 'no_findings',
    subject: `${tr.only(langs[0])('daily')} – ${bloc.name} – ${fmtYmd(ymd)}${d.noInput ? ' – ' + tr.only(langs[0])('noInputTitle') : ''}`,
    title: tr('daily'), sub: `${bloc.name} · ${fmtYmd(ymd)}`, paragraphs: trs.map((t) => t.summaryDaily),
    build: (opts) => buildDailyPdf(d, ctx, opts) });
}

// ───────── 3. Weekly report (7 days ending yesterday) ─────────
async function sendWeekly(bloc, ymd) {
  const startY = addDays(ymd, -7), endY = ymd;
  const start = startOfDay(startY, TZ).toISOString(), end = startOfDay(endY, TZ).toISOString();
  const prevStart = startOfDay(addDays(startY, -7), TZ).toISOString();
  const week = must(await obsQuery(bloc.id).gte('created_at', start).lt('created_at', end).order('created_at'));
  const prev = must(await obsQuery(bloc.id).gte('created_at', prevStart).lt('created_at', start));
  const closedInWeek = must(await obsQuery(bloc.id).gte('closed_at', start).lt('closed_at', end));
  const openList = must(await obsQuery(bloc.id).eq('status', 'open').lt('created_at', end).order('created_at'));
  week.forEach((o) => (o.localDay = zonedParts(new Date(o.created_at), TZ).ymd));
  const days = Array.from({ length: 7 }, (_, i) => addDays(startY, i));
  const stats = weeklyStats(week, prev, closedInWeek, days);
  const hotspots = findHotspots(week, week, { radius: settings.hotspot_radius_m, min: settings.hotspot_min });
  const trs = langs.map((l) => { const t = makeTr(l, settings); t.summaryWeekly = weeklySummary(stats, hotspots, openList.length, t); return t; });
  const mapImg = await mapSnapshot(week.map((o) => ({ lat: o.lat, lng: o.lng, label: '', severity: o.severity, status: o.status })),
    { lat: bloc.center_lat, lng: bloc.center_lng, zoom: bloc.zoom }).catch(() => null);
  const period = `${startY}_${addDays(endY, -1)}`;
  const periodLabel = `${fmtYmd(startY)} – ${fmtYmd(addDays(endY, -1))}`;
  // Photos of the week: up to 48, most severe first, then by date.
  const rank = { critical: 0, high: 1, medium: 2, low: 3 };
  const withPhoto = week.filter((o) => o.temp_photo_path).sort((a, b) => (rank[a.severity] ?? 4) - (rank[b.severity] ?? 4) || a.created_at.localeCompare(b.created_at));
  const photoList = withPhoto.slice(0, 48).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const photos = new Map();
  for (const o of photoList) photos.set(o.temp_photo_path, await download(o.temp_photo_path));
  const ctx = { tr, trs, bloc, settings, person, fmtDateTime, periodLabel, photos, brand: await loadBrand(), generatedLabel: `${tr('generated')} ${fmtDateTime(new Date())}` };
  const recipients = must(await sb.from('bloc_recipients').select('*').eq('bloc_id', bloc.id).eq('weekly', true));
  const wdata = { stats, hotspots, openNow: openList.length, openList: openList.slice(0, 60), mapImg, photoList, photoTotal: week.length };
  return deliver({ bloc, type: 'weekly', period, recipients, buildDocx: () => buildWeeklyDocx(wdata, ctx),
    subject: `${tr.only(langs[0])('weekly')} – ${bloc.name} – ${periodLabel}`,
    title: tr('weekly'), sub: `${bloc.name} · ${periodLabel}`, paragraphs: trs.map((t) => t.summaryWeekly),
    build: () => buildWeeklyPdf(wdata, ctx) });
}

// ───────── 4. "No input" warning ─────────
async function noInputCheck(bloc) {
  if (await alreadySent(bloc.id, 'no_input_alert', today)) return;
  const { count } = await obsQuery(bloc.id).select('id', { count: 'exact', head: true }).gte('created_at', startOfDay(today, TZ).toISOString());
  if (count) return;
  const to = (settings.alert_emails || []).map((email) => ({ email }));
  const t0 = makeTr(langs[0], settings);
  let status = 'sent', note = '';
  if (!to.length) status = 'no_recipients';
  else if (!emailEnabled) status = 'email_not_configured';
  else if (!DRY) {
    const time = `${String(loc.hh).padStart(2, '0')}:${String(loc.mm).padStart(2, '0')}`;
    try {
      await sendEmail({ to, senderName: settings.sender_name, subject: t0('alertSubject', { b: bloc.name, d: fmtYmd(today) }),
        html: emailHtml(tr('noInputTitle'), bloc.name, langs.map((l) => makeTr(l, settings)('alertBody', { b: bloc.name, d: fmtYmd(today), t: time }))) });
    } catch (e) { status = 'error'; note = e.message.slice(0, 500); }
  }
  await record({ bloc_id: bloc.id, type: 'no_input_alert', period: today, recipients: to.map((x) => x.email), status, note });
  log(`no-input alert ${bloc.name}: ${status}`);
}

// ───────── 5. Clean-up of temporary photos (30 days) ─────────
async function cleanup() {
  if (DRY) return;
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
  const old = must(await sb.from('observations').select('id, temp_photo_path, drive_link, closing_temp_path, closing_photo_link, created_at, closed_at')
    .lt('created_at', cutoff).or('temp_photo_path.not.is.null,closing_temp_path.not.is.null').limit(500));
  let removed = 0, kept = 0;
  for (const o of old) {
    const paths = [], patch = {};
    if (o.temp_photo_path) { if (o.drive_link || !driveEnabled) { paths.push(o.temp_photo_path); patch.temp_photo_path = null; } else kept++; }
    if (o.closing_temp_path && (!o.closed_at || o.closed_at < cutoff)) {
      if (o.closing_photo_link || !driveEnabled) { paths.push(o.closing_temp_path); patch.closing_temp_path = null; } else kept++;
    }
    if (!paths.length) continue;
    const { error } = await sb.storage.from(BUCKET).remove(paths);
    if (error) { log('remove failed', o.id, error.message); continue; }
    must(await sb.from('observations').update(patch).eq('id', o.id));
    removed += paths.length;
  }
  log(`Clean-up: removed ${removed} temporary photo(s)${kept ? `, kept ${kept} not yet archived` : ''}`);
}

// ───────── Main ─────────
const errors = [];
const results = [];
const attempt = async (label, fn) => { try { const r = await fn(); if (r && r.bloc) results.push(r); } catch (e) { errors.push(`${label}: ${e.message}`); log('ERROR', label, e.stack || e.message); } };
const setRequest = async (patch) => { if (REQUEST && !DRY) await sb.from('report_requests').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', REQUEST); };
await setRequest({ status: 'running' });

if (args.force) await attempt('archive', archive); // a manual run also archives photos, so links are in the report

if (args.force === 'daily') {
  for (const b of blocs) await attempt(`daily ${b.name}`, () => sendDaily(b, today));
} else if (args.force === 'weekly') {
  for (const b of blocs) await attempt(`weekly ${b.name}`, () => sendWeekly(b, today));
} else {
  await attempt('archive', archive);
  const dailyMin = toMinutes(settings.daily_time), weeklyMin = toMinutes(settings.weekly_time), warnMin = toMinutes(settings.no_input_time);
  for (const b of blocs) {
    if (nowMin >= warnMin && nowMin < dailyMin) await attempt(`no-input ${b.name}`, () => noInputCheck(b));
    // Reports are sent by hand from Admin › Reports (decision 30 Nov 2026). Automatic sending only if settings.auto_reports = true.
    if (!AUTO_REPORTS) continue;
    if (nowMin >= dailyMin && !(await alreadySent(b.id, 'daily', today))) await attempt(`daily ${b.name}`, () => sendDaily(b, today));
    if (loc.weekday === settings.weekly_day && nowMin >= weeklyMin) {
      const period = `${addDays(today, -7)}_${addDays(today, -1)}`;
      if (!(await alreadySent(b.id, 'weekly', period))) await attempt(`weekly ${b.name}`, () => sendWeekly(b, today));
    }
  }
  await attempt('cleanup', cleanup);
}
await setRequest(errors.length && !results.length ? { status: 'error', error: errors.join('\n').slice(0, 1000), result: results }
  : { status: 'done', result: results, error: errors.length ? errors.join('\n').slice(0, 1000) : null });
if (errors.length) { console.error('Finished with errors:\n' + errors.join('\n')); process.exit(1); }
log('Done');
