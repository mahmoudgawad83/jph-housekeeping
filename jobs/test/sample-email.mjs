// Writes out/sample-email.html: what recipients see in the daily e-mail body (sample data).
import fs from 'node:fs/promises';
import { makeTr } from '../lib/text.mjs';
import { dailySummary } from '../lib/analysis.mjs';
import { renderEmail, renderFindings } from '../lib/email-html.mjs';
const settings = { categories: [{ key: 'spillage', en: 'Spillage', fr: 'Déversement' }, { key: 'waste', en: 'Waste', fr: 'Déchets' }, { key: 'obstruction', en: 'Obstruction', fr: 'Obstruction' }],
  severities: [{ key: 'low', en: 'Low', fr: 'Faible' }, { key: 'medium', en: 'Medium', fr: 'Moyenne' }, { key: 'high', en: 'High', fr: 'Élevée' }, { key: 'critical', en: 'Critical', fr: 'Critique' }] };
const tr = makeTr('both', settings);
const o = (n, area, category, severity, status, hh, who, comment) => ({ n, area, category, severity, status, created_at: `2026-11-29T${hh}:00Z`, supervisor_id: who, comment });
const d = { today: [o(1, 'Convoyeur C3', 'spillage', 'high', 'open', '09:12', 'a', 'Déversement sous la bande, environ 2 m²'), o(2, 'Porte 2', 'waste', 'medium', 'closed', '10:40', 'b', 'Sacs vides près de l’entrée'), o(3, 'Hangar stockage', 'obstruction', 'critical', 'open', '11:05', 'a', 'Palettes devant la sortie de secours')],
  carried: [{}, {}], hotspots: [], closedToday: 1, supervisors: ['a', 'b'], noInput: false };
const people = { a: 'Youssef Amrani', b: 'Fatima Benali' };
const paras = ['fr', 'en'].map((l) => dailySummary(d, makeTr(l, settings)));
const html = renderEmail(tr, tr('daily'), 'Bloc 7 · 29/11/2026', paras, renderFindings(tr, d, (x) => x.slice(11, 16), (id) => people[id]));
await fs.mkdir('out', { recursive: true }); await fs.writeFile('out/sample-email.html', `<!doctype html><meta charset="utf-8"><body style="margin:0">${html}</body>`);
console.log('ok');
