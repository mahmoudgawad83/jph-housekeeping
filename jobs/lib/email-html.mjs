// HTML for report e-mails (inline styles for e-mail clients). Recipients never get Drive links (admin backup only).
export function renderEmail(tr, title, sub, paragraphs, extra = '') {
  const e = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return `<div style="font-family:Inter,Segoe UI,Arial,sans-serif;color:#1E293B;max-width:720px;margin:auto;background:#F8FAFC;padding:24px">
  <div style="background:#fff;border:1px solid #E2E8F0;border-top:4px solid #253C8D;border-radius:12px;padding:24px">
  <h1 style="font-size:20px;margin:0 0 4px;color:#253C8D;font-family:Verdana,Arial,sans-serif">${e(title)}</h1><p style="margin:0 0 16px;color:#475569">${e(sub)}</p>
  ${paragraphs.map((p, i) => `<p style="margin:0 0 10px;line-height:1.5;${i ? 'color:#475569' : ''}">${e(p)}</p>`).join('')}
  ${extra}
  <p style="margin:16px 0 0;color:#475569;font-size:13px">${e(tr('emailIntro'))}</p></div></div>`;
}

export function renderFindings(tr, d, fmtTime, person) {
  const e = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const SEV = { low: ['#E2E8F0', '#334155'], medium: ['#FEF3C7', '#92400E'], high: ['#FFEDD5', '#9A3412'], critical: ['#FEE2E2', '#991B1B'] };
  const th = (x) => `<th style="text-align:left;padding:8px 10px;background:#253C8D;color:#fff;font-size:11px;font-weight:600;line-height:1.3">${e(x)}</th>`;
  const td = (x, extra = '') => `<td style="padding:8px 10px;border-bottom:1px solid #E2E8F0;font-size:13px;vertical-align:top;${extra}">${x}</td>`;
  const rows = d.today.map((o) => {
    const [bg, fg] = SEV[o.severity] || SEV.low;
    const sev = `<span style="display:inline-block;padding:2px 8px;border-radius:10px;background:${bg};color:${fg};font-weight:600;font-size:12px;white-space:nowrap">${e(tr.sev(o.severity))}</span>`;
    const st = o.status === 'closed' ? `<span style="color:#166534;font-weight:600">${e(tr('closed'))}</span>` : `<span style="color:#1E40AF;font-weight:600">${e(tr('open'))}</span>`;
    const area = `<b>${e(o.area || '—')}</b>${o.comment ? `<br><span style="color:#475569;font-size:12px">${e(o.comment)}</span>` : ''}`;
    const when = `<span style="white-space:nowrap">${e(fmtTime(o.created_at))}</span><br><span style="color:#475569;font-size:12px">${e(person(o.supervisor_id))}</span>`;
    return `<tr>${td(e(o.n), 'color:#475569')}${td(area)}${td(e(tr.cat(o.category)))}${td(sev)}${td(st)}${td(when)}</tr>`;
  }).join('');
  const carried = d.carried.length ? `<p style="margin:10px 0 0;font-size:13px;color:#475569">${e(tr('carried'))}: <b>${d.carried.length}</b></p>` : '';
  return `<h2 style="font-size:15px;color:#253C8D;margin:18px 0 8px;font-family:Verdana,Arial,sans-serif">${e(tr('findingsToday'))} (${d.today.length})</h2>
  <div style="overflow-x:auto"><table style="border-collapse:collapse;width:100%;border:1px solid #E2E8F0">
  <tr>${th('#')}${th(tr('area'))}${th(tr('category'))}${th(tr('severity'))}${th(tr('status'))}${th(tr('time'))}</tr>${rows}</table></div>${carried}`;
}

