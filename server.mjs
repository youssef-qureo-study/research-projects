import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3210);
const recentGenerations = new Map();
loadEnv(path.join(root, '.env'));

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}
function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function generationAllowed(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.socket.remoteAddress || 'unknown';
  const now = Date.now(), windowMs = 60_000, limit = 8;
  const previous = recentGenerations.get(ip) || [];
  const fresh = previous.filter(time => now - time < windowMs);
  if (fresh.length >= limit) return false;
  fresh.push(now);
  recentGenerations.set(ip, fresh);
  if (recentGenerations.size > 2000) for (const [key, times] of recentGenerations) if (!times.some(time => now - time < windowMs)) recentGenerations.delete(key);
  return true;
}
function safeSources(list) {
  const unique = new Map();
  for (const s of list || []) {
    const url = String(s?.url || '').trim();
    if (!/^https?:\/\//i.test(url) || unique.has(url)) continue;
    unique.set(url, { title: String(s.title || new URL(url).hostname).slice(0, 200), url });
  }
  return [...unique.values()].slice(0, 20);
}
function collectOpenAISources(data) {
  const sources = [];
  for (const item of data.output || []) {
    if (item.type === 'web_search_call') {
      for (const s of item.action?.sources || []) sources.push({ title: s.title, url: s.url });
    }
    for (const block of item.content || []) {
      for (const a of block.annotations || []) if (a.type === 'url_citation') sources.push({ title: a.title, url: a.url });
    }
  }
  return safeSources(sources);
}
function collectGemini(data) {
  const texts = [], sources = [];
  for (const step of data.steps || []) {
    for (const block of step.content || []) {
      if (block.type === 'text' && block.text) texts.push(block.text);
      for (const a of block.annotations || []) if (a.type === 'url_citation') sources.push({ title: a.title, url: a.url });
    }
  }
  return { text: data.output_text || texts.join('\n'), sources: safeSources(sources) };
}
function makePrompt(input, sources) {
  const isEnglish = input.subject === 'en';
  const lang = isEnglish ? 'English' : 'Arabic';
  const team = input.mode === 'group';
  const approaches = {
    analytical: isEnglish ? 'analytical, evidence-led structure' : 'بناء تحليلي قائم على الأدلة',
    chronological: isEnglish ? 'chronological structure' : 'بناء زمني مرتب',
    comparative: isEnglish ? 'comparative structure' : 'بناء مقارن',
  };
  const angles = input.angles.map((a, i) => `${i + 1}. ${a}`).join('\n');
  const headings = team
    ? (isEnglish ? 'Use exactly these five section headings, in order: `## Angle 1: ...` through `## Angle 5: ...`.' : 'استخدم خمسة عناوين بالضبط بهذا الشكل والترتيب: `## زاوية 1: ...` إلى `## زاوية 5: ...`.')
    : (isEnglish ? 'Use one heading in this form: `## Angle 1: ...`.' : 'استخدم عنوانًا واحدًا بهذا الشكل: `## زاوية 1: ...`.');
  const refText = sources.map((s,i)=>`[${i+1}] ${s.title}; ${s.author||'author not listed'}; ${s.year||'date not listed'}; ${s.type||'scholarly record'}; ${s.url}${s.abstract?`; abstract: ${s.abstract}`:''}`).join('\n');
  return `Write a complete, well-sourced research paper in ${lang}. The student will review and edit it. Do not imitate a student's voice or disguise AI assistance.\n\nSubject: ${input.subjectLabel}\nTopic: ${input.topic}\nMain research question: ${input.question}\nRequired research angles:\n${angles}\n\nLength target: ${team ? 'exactly 600 words for each of five angle sections, 3000 total.' : 'exactly 600 words for the selected angle.'} Count body text only; exclude document title, question line, section headings, and the reference list. ${team ? 'Place the opening context inside section 1 and overall conclusion inside section 5. Do not add an introduction/conclusion outside those five sections.' : 'Include a short introduction and conclusion within the 600 words.'} ${headings}\n\nUse a ${approaches[input.approach] || approaches.analytical}. For this generation, use this organizational emphasis: ${input.variation || 'balanced evidence-led discussion'}. Vary the framing and organization when asked, while keeping facts and citations accurate. Cite factual claims using only bracketed source numbers like [1] and only when the supplied record is genuinely relevant. The following source records were retrieved from Crossref; do not invent publication details, cite a source not listed, or imply you read material whose abstract/text is not included. If these sources do not substantiate a detail, phrase it cautiously without a citation. Prefer books, textbook/curriculum materials, academic papers and established newspapers when suitable. Do not use Wikipedia.\n${refText}\n\nReturn clean Markdown with only the required section heading(s) and body. Do not include a title, question line, cover page, or references section; the site adds the title and clickable references. Keep the result editable. Do not add a word-count note.`;
}
async function findReferences(input) {
  const terms = [input.topic, ...input.angles].join(' ');
  const url = new URL('https://api.crossref.org/works');
  url.searchParams.set('query.bibliographic', terms);
  url.searchParams.set('rows', '18');
  url.searchParams.set('select', 'title,author,published,created,URL,DOI,type,abstract,score');
  const response = await fetch(url, { headers: { 'User-Agent': 'ResearchProjects/1.0 (educational project)' }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error('تعذر جلب بيانات المراجع الآن. حاول مرة أخرى بعد قليل.');
  const data = await response.json();
  const items = data.message?.items || [];
  const normalized = items.map(item => {
    const dateParts = item.published?.['date-parts']?.[0] || item.created?.['date-parts']?.[0] || [];
    const author = (item.author || []).slice(0,2).map(a => [a.given,a.family].filter(Boolean).join(' ')).join('، ');
    return { title: (item.title?.[0] || '').replace(/<[^>]*>/g, '').trim(), author, year: dateParts[0] ? String(dateParts[0]) : '', type: item.type || '', url: item.URL || (item.DOI ? `https://doi.org/${item.DOI}` : ''), abstract: String(item.abstract || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g,' ').slice(0,1200), score: Number(item.score)||0 };
  }).filter(item => item.title && /^https:\/\//i.test(item.url) && ['book','book-chapter','journal-article','newspaper-article','report','reference-book','monograph','dissertation'].includes(item.type));
  const unique = new Map();
  for (const item of normalized) if (!unique.has(item.url)) unique.set(item.url, item);
  return [...unique.values()].sort((a,b)=>b.score-a.score).slice(0,6);
}
async function readBody(req) {
  let raw = '';
  for await (const part of req) {
    raw += part;
    if (raw.length > 60000) throw new Error('الطلب أكبر من الحجم المسموح.');
  }
  return JSON.parse(raw || '{}');
}
async function generate(input) {
  if (!['openai', 'gemini'].includes(input.provider)) throw new Error('اختر OpenAI أو Gemini.');
  if (!['ar', 'en', 'history'].includes(input.subject)) throw new Error('المادة المختارة غير صالحة.');
  if (!['individual', 'group'].includes(input.mode)) throw new Error('نوع المشروع غير صالح.');
  if (!process.env.GEMINI_API_KEY) throw new Error('خدمة Gemini لم تُجهز في موقع الاستضافة بعد.');
  if (!Array.isArray(input.angles) || input.angles.length !== (input.mode === 'group' ? 5 : 1)) throw new Error('عدد زوايا البحث لا يطابق نوع المشروع.');
  if (input.angles.some(a => typeof a !== 'string' || a.length > 600)) throw new Error('إحدى زوايا البحث غير صالحة.');
  if (typeof input.topic !== 'string' || input.topic.length > 300 || typeof input.question !== 'string' || input.question.length > 1000) throw new Error('بيانات الموضوع غير صالحة.');
  if (input.provider !== 'gemini') throw new Error('الخدمة المتاحة حاليًا هي Gemini.');
  const sources = await findReferences(input);
  if (!sources.length) throw new Error('لم أجد مراجع أكاديمية مطابقة للموضوع. جرّب اختيار موضوع آخر.');
  const prompt = makePrompt(input, sources);
  const key = process.env.GEMINI_API_KEY;
  const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite', input: prompt }),
    signal: AbortSignal.timeout(180000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || 'تعذر الوصول إلى Gemini. تحقق من المفتاح والخطة.');
  const result = collectGemini(data);
  return { ...result, sources, provider: 'gemini' };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname.startsWith('/api/')) {
    if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, { openai: Boolean(process.env.OPENAI_API_KEY), gemini: Boolean(process.env.GEMINI_API_KEY) });
    if (req.method === 'POST' && url.pathname === '/api/generate') {
      if (!generationAllowed(req)) return json(res, 429, { error: 'تم بلوغ حد الطلبات المؤقت. انتظر دقيقة ثم حاول مجددًا.' });
      try { return json(res, 200, await generate(await readBody(req))); }
      catch (error) { return json(res, 400, { error: error.message || 'تعذر إنشاء البحث.' }); }
    }
    return json(res, 404, { error: 'المسار غير موجود.' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'الطلب غير مسموح.' });
  const pathname = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const allowedFiles = new Map([['/index.html', path.join(root, 'index.html')], ['/research-app.js', path.join(root, 'research-app.js')]]);
  const target = allowedFiles.get(pathname);
  if (!target) return json(res, 403, { error: 'الملف غير متاح.' });
  fs.readFile(target, (error, data) => {
    if (error) return json(res, 404, { error: 'الصفحة غير موجودة.' });
    const type = target.endsWith('.html') ? 'text/html; charset=utf-8' : target.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/plain; charset=utf-8';
    res.writeHead(200, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});
server.listen(port, process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1'), () => console.log(`Research project builder listening on ${port}`));
