// Small, safe markdown renderer: everything is escaped first, only known markup is produced.
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function inline(src, agentId) {
  const kept = [];
  const keep = (html) => `\u0000${kept.push(html) - 1}\u0000`;
  let s = src.replace(/\u0000/g, '');
  s = s.replace(/(`+)(.+?)\1/g, (_, t, c) => keep(`<code>${esc(c.trim())}</code>`));
  // Files in the agent's workspace: pictures show, video/audio play, anything else becomes a file card.
  const local = (url) => {
    const rel = url.replace(/^.*\/workspace\//, '').replace(/^\.?\//, '').split(/[?#]/)[0];
    let decoded = rel; try { decoded = decodeURIComponent(rel); } catch {}
    return { name: decoded.split('/').pop(), at: `/api/agents/${agentId}/files/${decoded.split('/').map(encodeURIComponent).join('/')}` };
  };
  const card = (f, label) => keep(`<a class="filecard" href="${esc(f.at)}?download" download="${esc(f.name)}"><span class="fileicon">${esc((f.name.match(/\.([a-z0-9]{1,5})$/i) || [, 'file'])[1].toUpperCase())}</span><span><b>${esc(label || f.name)}</b>${label && label !== f.name ? `<small>${esc(f.name)}</small>` : ''}</span></a>`);
  s = s.replace(/!?\[([^\]]*)\]\(<?([^)>\s]+)>?\)/g, (all, alt, url) => {
    const pic = all[0] === '!', web = /^https?:\/\//i.test(url);
    if (web) return pic ? keep(`<a href="${esc(url)}" target="_blank" rel="noopener"><img src="${esc(url)}" alt="${esc(alt)}" loading="lazy"></a>`) : all;
    if (/^([a-z][a-z0-9+.-]*:|#)/i.test(url)) return pic ? keep(esc(alt)) : all;
    const f = local(url);
    if (/\.(png|jpe?g|gif|webp)$/i.test(f.name)) return pic
      ? keep(`<a href="${esc(f.at)}" target="_blank" rel="noopener"><img src="${esc(f.at)}" alt="${esc(alt)}" loading="lazy"></a>`)
      : card(f, alt);
    if (pic && /\.html?$/i.test(f.name)) {
      // A little agent-made page, live in the chat. Sandboxed with an opaque origin, like the agent's own page.
      const src = `/embed/${agentId}/${f.at.split('/files/')[1]}`;
      return keep(`<span class="embed" data-src="${esc(src)}"><iframe src="${esc(src)}" title="${esc(alt || f.name)}" sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals" loading="lazy"></iframe><a class="embed-open" href="${esc(src)}" target="_blank" rel="noopener">${esc(alt || f.name)} ↗</a></span>`);
    }
    if (pic && /\.(mp4|webm|mov)$/i.test(f.name)) return keep(`<video src="${esc(f.at)}" controls playsinline preload="metadata"></video>`);
    if (pic && /\.(mp3|m4a)$/i.test(f.name)) return keep(`<audio src="${esc(f.at)}" controls preload="metadata"></audio>`);
    return card(f, alt);
  });
  const link = (url, label) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  s = s.replace(/\[([^\]]+)\]\(<?((?:https?:\/\/|mailto:)[^)>\s]+)>?\)/g, (_, label, url) => keep(link(url, esc(label))));
  s = s.replace(/https?:\/\/[^\s<>\u0000]+[^\s<>\u0000.,;:!?)\]'"*]/g, (url) => keep(link(url, esc(url))));
  s = esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*([^\s*][^*]*?)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^\s_][^_]*?)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>');
  for (let i = 0; i < 3 && s.includes('\u0000'); i++) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => kept[n]);
  return s;
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const cells = (l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

function list(items, id) {
  let html = '', i = 0;
  const indent = items[0].indent, ordered = /\d/.test(items[0].mark);
  while (i < items.length) {
    let j = i + 1;
    while (j < items.length && items[j].indent > indent) j++;
    html += `<li>${inline(items[i].text, id)}${j > i + 1 ? list(items.slice(i + 1, j), id) : ''}</li>`;
    i = j;
  }
  return ordered ? `<ol start="${parseInt(items[0].mark, 10)}">${html}</ol>` : `<ul>${html}</ul>`;
}

export function md(text, id) {
  const lines = String(text).replace(/\r/g, '').split('\n');
  let html = '', i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const fence = l.match(/^\s*(```+|~~~+)/);
    if (fence) {
      const body = []; i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++; html += `<pre><code>${esc(body.join('\n'))}</code></pre>`; continue;
    }
    const h = l.match(/^(#{1,6})\s+(.*)$/);
    if (h) { html += `<h4>${inline(h[2], id)}</h4>`; i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { html += '<hr>'; i++; continue; }
    if (/^\s*>/.test(l)) {
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      html += `<blockquote>${md(body.join('\n'), id)}</blockquote>`; continue;
    }
    if (l.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] || '')) {
      const row = (r, t) => `<tr>${cells(r).map((c) => `<${t}>${inline(c, id)}</${t}>`).join('')}</tr>`;
      html += `<div class="table"><table><thead>${row(l, 'th')}</thead><tbody>`; i += 2;
      while (i < lines.length && lines[i].includes('|')) html += row(lines[i++], 'td');
      html += '</tbody></table></div>'; continue;
    }
    if (ITEM.test(l)) {
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(ITEM);
        if (m) items.push({ indent: m[1].length, mark: m[2], text: m[3] });
        else if (lines[i].trim() && /^\s+/.test(lines[i])) items[items.length - 1].text += ' ' + lines[i].trim();
        else if (!lines[i].trim() && ITEM.test(lines[i + 1] || '')) { /* loose list */ } else break;
        i++;
      }
      const min = Math.min(...items.map((x) => x.indent)); items[0].indent = min;
      html += list(items, id); continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|>|#{1,6}\s)/.test(lines[i]) && !(para.length && ITEM.test(lines[i]))) para.push(lines[i++]);
    html += `<p>${para.map((x) => inline(x, id)).join('<br>')}</p>`;
  }
  return html;
}
