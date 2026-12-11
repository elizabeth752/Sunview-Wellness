/* Recovery Reach blog format: inline citations, added at render time. The
   body copy in src/data/posts.js is not edited.

   src/data/blogExtras.js lists, per post, where each source is cited: the
   last words of the sentence the source supports, copied exactly from the
   post ("anchor"). The superscript goes right after that sentence and links
   to the numbered Sources list (#src-n). Each anchor was checked against the
   source itself. An anchor that no longer matches the text is skipped, never
   guessed. Key Takeaways write [[n]] or [[2, 5]].

   Plain JS so build scripts can import it too. */

const sup = (ns) => `<sup class="sv-cite">${ns.map((n) => `<a href="#src-${n}" aria-label="Source ${n}">${n}</a>`).join(',')}</sup>`;

/* Insert citations into body HTML. Returns { html, missed } (anchors not found). */
export function addCitations(html, cites = []) {
  // Visible text of the body with a map from each text character to its HTML index.
  let text = '';
  const at = [];
  for (let i = 0; i < html.length; i++) {
    if (html[i] === '<') { i = html.indexOf('>', i); if (i < 0) break; continue; }
    const ent = html[i] === '&' && html.slice(i, i + 10).match(/^&(amp|lt|gt|quot|nbsp|#39);/);
    if (ent) { text += { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" }[ent[1]]; i += ent[0].length - 1; at.push(i); continue; }
    text += html[i];
    at.push(i);
  }
  const marks = new Map(); // html insert position → source numbers
  const missed = [];
  for (const { n, anchor } of cites) {
    const k = text.indexOf(anchor);
    if (k < 0 || text.indexOf(anchor, k + 1) >= 0) { missed.push({ n, anchor }); continue; }
    let pos = at[k + anchor.length - 1] + 1;
    // Step past closing inline tags so the superscript sits outside a link or bold run.
    for (let m; (m = html.slice(pos).match(/^<\/(a|strong|em|b|i|span)>/)); ) pos += m[0].length;
    marks.set(pos, [...(marks.get(pos) ?? []), n]);
  }
  let out = html;
  for (const pos of [...marks.keys()].sort((a, b) => b - a)) {
    const ns = [...new Set(marks.get(pos))].sort((a, b) => a - b);
    out = out.slice(0, pos) + sup(ns) + out.slice(pos);
  }
  return { html: out, missed };
}

/* [[n]] / [[2, 5]] → superscripts, only for sources that exist. */
export function citeMarks(s, count) {
  return s.replace(/\s?\[\[(\d+(?:\s*,\s*\d+)*)\]\]/g, (_m, list) => {
    const ns = list.split(',').map((x) => +x.trim()).filter((n) => n >= 1 && n <= count);
    return ns.length ? sup(ns) : '';
  });
}
