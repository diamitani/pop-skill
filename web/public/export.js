// Word and PDF downloads, built in the browser from the drafted markdown.
import { marked } from 'https://cdn.jsdelivr.net/npm/marked@12.0.2/+esm';

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };
const dec = (s) => String(s ?? '').replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e) => ENT[e]);

// Inline markdown to plain runs: {text, bold, italic, strike, code, link, br}
function runs(tokens, style = {}) {
  const out = [];
  for (const t of tokens || []) {
    if (t.type === 'strong') out.push(...runs(t.tokens, { ...style, bold: true }));
    else if (t.type === 'em') out.push(...runs(t.tokens, { ...style, italic: true }));
    else if (t.type === 'del') out.push(...runs(t.tokens, { ...style, strike: true }));
    else if (t.type === 'link') out.push(...runs(t.tokens, { ...style, link: /^(https?:|mailto:)/i.test(t.href) ? t.href : undefined }));
    else if (t.type === 'br') out.push({ br: true });
    else if (t.type === 'codespan') out.push({ ...style, text: dec(t.text), code: true });
    else if (t.tokens) out.push(...runs(t.tokens, style));
    else out.push({ ...style, text: dec(t.type === 'html' ? t.raw.replace(/<br\s*\/?>/gi, '\n') : t.text ?? t.raw).replace(/\n/g, ' ') });
  }
  return out;
}

// Mermaid fence to a PNG. Plain SVG labels, because HTML labels cannot be drawn to a canvas.
async function picture(code) {
  try {
    const mermaid = (await import('https://cdn.jsdelivr.net/npm/mermaid@11.4.1/+esm')).default;
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
    const src = `%%{init: {"htmlLabels": false, "flowchart": {"htmlLabels": false}}}%%\n${code}`;
    const { svg } = await mermaid.render(`x${Math.random().toString(36).slice(2)}`, src);
    const node = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg');
    const [, , w, h] = node.getAttribute('viewBox').split(/[ ,]+/).map(Number);
    node.setAttribute('width', w); node.setAttribute('height', h); node.style.maxWidth = '';
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(node))}`;
    await img.decode();
    const scale = Math.min(2, 4000 / Math.max(w, h));
    const canvas = document.createElement('canvas'); canvas.width = w * scale; canvas.height = h * scale;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return { url: canvas.toDataURL('image/png'), w, h };
  } catch { return null; } finally { document.querySelectorAll('body > [id^="dx"]').forEach((n) => n.remove()); }
}
const fit = (p, w, h) => { const s = Math.min(1, w / p.w, h / p.h); return [Math.round(p.w * s), Math.round(p.h * s)]; };

async function blocks(md) {
  const tokens = marked.lexer(md);
  const walk = async (list) => {
    for (const t of list) {
      if (t.type === 'code' && t.lang === 'mermaid') t.picture = await picture(t.text);
      if (t.items) for (const i of t.items) await walk(i.tokens);
    }
  };
  await walk(tokens);
  return tokens;
}

// ---- Word ----
export async function docxBlob(docs) {
  const d = await import('https://cdn.jsdelivr.net/npm/docx@8.5.0/+esm');
  let lists = 0;
  const text = (list, extra = {}) => list.map((r) => {
    if (r.br) return new d.TextRun({ break: 1 });
    const o = { text: r.text, bold: r.bold || extra.bold, italics: r.italic, strike: r.strike, font: r.code ? 'Courier New' : undefined };
    return r.link ? new d.ExternalHyperlink({ link: r.link, children: [new d.TextRun({ ...o, style: 'Hyperlink' })] }) : new d.TextRun(o);
  });
  const H = [d.HeadingLevel.HEADING_1, d.HeadingLevel.HEADING_2, d.HeadingLevel.HEADING_3, d.HeadingLevel.HEADING_4];
  const convert = (tokens, level = 0) => tokens.flatMap((t) => {
    if (t.type === 'heading') return [new d.Paragraph({ heading: H[Math.min(t.depth, 4) - 1], children: text(runs(t.tokens)) })];
    if (t.type === 'paragraph' || t.type === 'text') return [new d.Paragraph({ children: text(runs(t.tokens || [t])), spacing: { after: 120 } })];
    if (t.type === 'list') {
      const instance = ++lists, lv = Math.min(level, 3);
      return t.items.flatMap((item) => {
        const [first, ...rest] = item.tokens.filter((x) => x.type !== 'space');
        const lead = first && (first.type === 'text' || first.type === 'paragraph') ? first : null;
        const mark = item.task ? [{ text: item.checked ? '[x] ' : '[ ] ' }] : [];
        const head = new d.Paragraph({ children: text([...mark, ...(lead ? runs(lead.tokens || [lead]) : [])]), ...(t.ordered ? { numbering: { reference: 'ol', level: lv, instance } } : { bullet: { level: lv } }) });
        return [head, ...convert(lead ? rest : item.tokens, level + 1)];
      });
    }
    if (t.type === 'table') {
      const n = t.header.length, width = Math.floor(9360 / n);
      const row = (cells, bold) => new d.TableRow({ tableHeader: bold, children: cells.map((c) => new d.TableCell({ width: { size: width, type: d.WidthType.DXA }, margins: { top: 60, bottom: 60, left: 90, right: 90 }, children: [new d.Paragraph({ children: text(runs(c.tokens), { bold }) })] })) });
      return [new d.Table({ width: { size: width * n, type: d.WidthType.DXA }, columnWidths: Array(n).fill(width), rows: [row(t.header, true), ...t.rows.map((r) => row(r, false))] }), new d.Paragraph('')];
    }
    if (t.type === 'code') {
      if (t.picture) {
        const [width, height] = fit(t.picture, 600, 780);
        const data = Uint8Array.from(atob(t.picture.url.split(',')[1]), (c) => c.charCodeAt(0));
        return [new d.Paragraph({ children: [new d.ImageRun({ data, transformation: { width, height } })] })];
      }
      return t.text.split('\n').map((line) => new d.Paragraph({ children: [new d.TextRun({ text: line, font: 'Courier New', size: 18 })], shading: { fill: 'F3F3F3' } }));
    }
    if (t.type === 'blockquote') return convert(t.tokens, level).length ? t.tokens.filter((x) => x.type !== 'space').map((x) => new d.Paragraph({ children: text(runs(x.tokens || [x])), indent: { left: 480 } })) : [];
    if (t.type === 'hr') return [new d.Paragraph({ border: { bottom: { style: d.BorderStyle.SINGLE, size: 6, color: 'CCCCCC' } } })];
    return [];
  });
  const children = [];
  for (const [i, [title, md]] of docs.entries()) {
    const tokens = await blocks(md);
    if (i) children.push(new d.Paragraph({ children: [new d.PageBreak()] }));
    if (!(tokens[0]?.type === 'heading' && tokens[0].depth === 1)) children.push(new d.Paragraph({ heading: H[0], children: [new d.TextRun(title)] }));
    children.push(...convert(tokens));
  }
  const file = new d.Document({
    creator: 'POP', title: docs.length === 1 ? docs[0][0] : 'POP project package',
    styles: { default: { document: { run: { font: 'Calibri', size: 22 } } } },
    numbering: { config: [{ reference: 'ol', levels: [0, 1, 2, 3].map((level) => ({ level, format: d.LevelFormat.DECIMAL, text: `%${level + 1}.`, alignment: d.AlignmentType.LEFT, style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } } })) }] },
    sections: [{ children }],
  });
  return d.Packer.toBlob(file);
}

// ---- PDF ----
let pdfLib;
const script = (src) => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => { s.remove(); no(new Error('Could not load the PDF tool. Check your connection and try again.')); }; document.head.append(s); });
async function pdfTool() {
  pdfLib ||= (async () => {
    const base = 'https://cdn.jsdelivr.net/npm/pdfmake@0.2.10/build/';
    await script(`${base}pdfmake.min.js`); await script(`${base}vfs_fonts.js`);
    return window.pdfMake;
  })().catch((e) => { pdfLib = null; throw e; });
  return pdfLib;
}
// The bundled PDF font has no emoji or arrow glyphs.
const safe = (s) => s.replace(/→/g, '->').replace(/←/g, '<-').replace(/[☐□]/g, '[ ]').replace(/[☑✅✓✔]/g, '[x]').replace(/≥/g, '>=').replace(/≤/g, '<=').replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '');
const inline = (list, extra = {}) => list.map((r) => r.br ? '\n' : { text: safe(r.text), bold: r.bold || extra.bold, italics: r.italic, decoration: r.strike ? 'lineThrough' : r.link ? 'underline' : undefined, link: r.link, color: r.link ? '#5b2fd6' : undefined, background: r.code ? '#f0eef6' : undefined });
function pdfNodes(tokens) {
  return tokens.flatMap((t) => {
    if (t.type === 'heading') return [{ text: inline(runs(t.tokens)), style: `h${Math.min(t.depth, 4)}` }];
    if (t.type === 'paragraph' || t.type === 'text') return [{ text: inline(runs(t.tokens || [t])), margin: [0, 0, 0, 6] }];
    if (t.type === 'list') {
      const items = t.items.map((item) => {
        const inner = pdfNodes(item.tokens);
        if (item.task && inner[0]?.text) inner[0].text = [item.checked ? '[x] ' : '[ ] ', ...inner[0].text];
        if (inner[0]) inner[0].margin = [0, 0, 0, 2];
        return inner.length === 1 ? inner[0] : { stack: inner };
      });
      return [{ [t.ordered ? 'ol' : 'ul']: items, ...(t.ordered && t.start > 1 ? { start: t.start } : {}), margin: [0, 0, 0, 6] }];
    }
    if (t.type === 'table') {
      const cell = (c, bold) => ({ text: inline(runs(c.tokens), { bold }), fontSize: 9 });
      return [{ table: { headerRows: 1, widths: t.header.map(() => '*'), body: [t.header.map((c) => cell(c, true)), ...t.rows.map((r) => r.map((c) => cell(c, false)))] }, margin: [0, 2, 0, 10] }];
    }
    if (t.type === 'code') {
      if (t.picture) return [{ image: t.picture.url, fit: [515, 660], margin: [0, 4, 0, 10] }];
      return [{ text: safe(t.text), fontSize: 9, preserveLeadingSpaces: true, background: '#f3f3f3', margin: [0, 2, 0, 8] }];
    }
    if (t.type === 'blockquote') return [{ stack: pdfNodes(t.tokens), margin: [18, 0, 0, 6], color: '#55515e' }];
    if (t.type === 'hr') return [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 0.5, lineColor: '#cccccc' }], margin: [0, 6, 0, 8] }];
    return [];
  });
}
export async function pdfBlob(docs) {
  const pdfMake = await pdfTool();
  const content = [];
  for (const [i, [title, md]] of docs.entries()) {
    const tokens = await blocks(md);
    const own = tokens[0]?.type === 'heading' && tokens[0].depth === 1;
    const nodes = [...(own ? [] : [{ text: title, style: 'h1' }]), ...pdfNodes(tokens)];
    if (i && nodes[0]) nodes[0].pageBreak = 'before';
    content.push(...nodes);
  }
  const h = (fontSize, top) => ({ fontSize, bold: true, margin: [0, top, 0, 6] });
  const def = { content, pageSize: 'LETTER', pageMargins: [48, 48, 48, 48], info: { title: docs.length === 1 ? docs[0][0] : 'POP project package' }, defaultStyle: { fontSize: 10.5, lineHeight: 1.2 }, styles: { h1: h(19, 0), h2: h(14, 10), h3: h(12, 8), h4: h(11, 6) },
    footer: (page, pages) => ({ text: `${page} / ${pages}`, alignment: 'center', fontSize: 8, color: '#888888' }) };
  return new Promise((ok, no) => { try { pdfMake.createPdf(def).getBlob(ok); } catch (e) { no(e); } });
}
