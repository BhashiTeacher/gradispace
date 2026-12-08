const router    = require('express').Router();
const multer    = require('multer');
const pdfParse  = require('pdf-parse');
const db        = require('../db');
const { requireAuth }              = require('../middleware/auth');
const { checkAiLimit, requirePlan } = require('../middleware/plan');

// Single multer instance; per-endpoint limits validated in handlers
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// ── Claude API ────────────────────────────────────────────────────────────────
// The only place a model name lives. Override with ANTHROPIC_MODEL when a model
// is retired; every AI path (text, vision, PDF, import paper) goes through callClaude.
const ANTHROPIC_MODEL = (process.env.ANTHROPIC_MODEL || '').trim() || 'claude-sonnet-5-5';

// Current models think before answering, and that thinking counts against
// max_tokens, so leave room for it on top of a 20-question JSON array.
const MAX_TOKENS = 16000;

async function callClaude(messages, system) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: ANTHROPIC_MODEL, max_tokens: MAX_TOKENS, system, messages }),
  });
  if (!res.ok) {
    const body = await res.text();
    let apiError = null;
    try { apiError = JSON.parse(body).error; } catch {}

    // A retired or mistyped model comes back as 404 not_found_error.
    if (res.status === 404 && apiError?.type === 'not_found_error') {
      console.error(`[AI] AI model unavailable, update ANTHROPIC_MODEL (current: "${ANTHROPIC_MODEL}"). Anthropic said: ${apiError.message || body}`);
      const err = new Error('AI generation is temporarily unavailable. Nothing is wrong with your content — please try again later or contact support.');
      err.status = 503;
      err.code   = 'ai_model_unavailable';
      err.expose = true; // safe to show the teacher as-is
      throw err;
    }
    throw new Error(`Anthropic API error ${res.status}: ${body}`);
  }
  return res.json();
}

// The reply text is not always content[0]: thinking blocks can come first.
function responseText(aiRes) {
  return (aiRes.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
}

// ── JSON salvager ─────────────────────────────────────────────────────────────
function salvageJSON(raw) {
  let text = raw.replace(/^```json\s*/i,'').replace(/^```\s*/i,'').replace(/```\s*$/,'').trim();
  try { return JSON.parse(text); } catch {}
  const start = text.indexOf('[');
  if (start === -1) throw new Error('AI did not return a JSON array.');
  text = text.slice(start);
  const objects = [];
  let depth = 0, objStart = -1, inString = false, escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') { if (depth === 1) objStart = i; depth++; }
    else if (ch === '}') {
      depth--;
      if (depth === 1 && objStart !== -1) {
        try { objects.push(JSON.parse(text.slice(objStart, i + 1))); } catch {}
        objStart = -1;
      }
    } else if (ch === '[') depth++;
    else if (ch === ']') depth--;
  }
  if (!objects.length) throw new Error('Could not parse any questions from AI response.');
  return objects;
}

async function incrementAiUsage(teacherId) {
  await db.query('UPDATE teachers SET ai_usage_month=ai_usage_month+1 WHERE id=$1', [teacherId]);
}

// ── Question type counts ──────────────────────────────────────────────────────
const MAX_GENERATE = 20;

// Parse mcqCount/saCount from a request body. Zero is a real value ("none of this
// type"), so it must not collapse to undefined. Returns null when no counts given.
function parseTypeCounts(body) {
  const mq = Math.max(parseInt(body.mcqCount) || 0, 0);
  const sq = Math.max(parseInt(body.saCount)  || 0, 0);
  if (mq + sq === 0) return null;
  const saCount  = Math.min(sq, MAX_GENERATE);
  const mcqCount = Math.min(mq, MAX_GENERATE - saCount);
  return { mcqCount, saCount };
}

function buildTypeSpec(n, difficulty, counts) {
  if (!counts) return `Generate exactly ${n} questions at ${difficulty} difficulty.`;
  const { mcqCount, saCount } = counts;
  return `Generate exactly ${mcqCount} multiple choice questions (MCQ) and exactly ${saCount} short answer questions at ${difficulty} difficulty.
${saCount === 0 ? 'Do NOT generate any short answer questions. MCQ ONLY.' : ''}
${mcqCount === 0 ? 'Do NOT generate any MCQ questions. Short answer ONLY.' : ''}
Total questions to generate: ${mcqCount + saCount}

Each question must have a "type" field:
- MCQ questions: type = "mcq", must have an options array with A/B/C/D and an answer letter
- Short answer questions: type = "short_answer", no options, just stem and a short model answer in "answer"

IMPORTANT: Return EXACTLY ${mcqCount} "mcq" type and EXACTLY ${saCount} "short_answer" type. No exceptions.`;
}

// ── Generate system prompt ────────────────────────────────────────────────────
function buildGenerateSystem(n, difficulty, subject, topic, gradeLevel, counts = null) {
  return `You are an expert exam question writer for ${subject || 'general'} at ${gradeLevel || 'school'} level.
${buildTypeSpec(n, difficulty, counts)}
Return ONLY a valid JSON array:
[{
  "type": "mcq" | "short_answer",
  "stem": "question text",
  "options": [{"letter":"A","text":"..."},{"letter":"B","text":"..."},{"letter":"C","text":"..."},{"letter":"D","text":"..."}],
  "answer": "A",
  "part": "Part 1",
  "partInstruction": "For each question, choose the correct answer.",
  "subject": "${subject || ''}",
  "gradeLevel": "${gradeLevel || ''}",
  "topic": "${topic || ''}",
  "difficulty": "${difficulty}"
}]
For mcq include all 4 options and the correct answer letter. For short_answer omit options and give a brief model answer. No markdown, no explanation, just the JSON array.`;
}

function normalizeType(q) {
  const t = String(q.type || '').toLowerCase().replace(/[\s-]+/g, '_');
  if (t === 'short_answer' || t === 'sa' || t === 'short') return 'short_answer';
  if (t === 'mcq' || t === 'multiple_choice') return 'mcq';
  return Array.isArray(q.options) && q.options.length >= 2 ? 'mcq' : 'short_answer';
}

// Split generated questions by type and trim any excess beyond the requested counts.
function applyTypeCounts(questions, counts) {
  const mcq = [], sa = [];
  for (const q of questions) {
    const type = normalizeType(q);
    if (type === 'mcq') mcq.push({ ...q, type });
    else { const { options: _o, ...rest } = q; sa.push({ ...rest, type }); }
  }
  return { mcq: mcq.slice(0, counts.mcqCount), sa: sa.slice(0, counts.saCount) };
}

// Call Claude and guarantee the returned MCQ/short-answer split matches `counts`:
// excess questions of a type are dropped, and a shortfall triggers one top-up call.
async function generateQuestions(content, { n, difficulty, subject, topic, gradeLevel, counts }) {
  const system = buildGenerateSystem(n, difficulty, subject, topic, gradeLevel, counts);
  const aiRes  = await callClaude([{ role: 'user', content }], system);
  const first  = salvageJSON(responseText(aiRes));
  if (!counts) return first;

  let { mcq, sa } = applyTypeCounts(first, counts);
  const missing = { mcqCount: counts.mcqCount - mcq.length, saCount: counts.saCount - sa.length };
  if (missing.mcqCount > 0 || missing.saCount > 0) {
    console.log('[AI] Type count shortfall, topping up:', missing);
    const existing = [...mcq, ...sa].map(q => `- ${q.stem}`).join('\n');
    const topUpContent = [
      ...(Array.isArray(content) ? content : [{ type: 'text', text: content }]),
      { type: 'text', text: `Generate additional, different questions. Do not repeat any of these:\n${existing}` },
    ];
    const topUpSystem = buildGenerateSystem(missing.mcqCount + missing.saCount, difficulty, subject, topic, gradeLevel, missing);
    try {
      const extraRes = await callClaude([{ role: 'user', content: topUpContent }], topUpSystem);
      const extra    = applyTypeCounts(salvageJSON(responseText(extraRes)), missing);
      mcq = mcq.concat(extra.mcq);
      sa  = sa.concat(extra.sa);
    } catch (err) {
      console.log('[AI] Top-up failed:', err.message);
    }
  }
  return [...mcq, ...sa];
}

// ── Scanned PDF helper ────────────────────────────────────────────────────────
// Converts up to 5 pages to PNG via pdf2pic (needs ImageMagick+Ghostscript).
// Falls back to Claude's native document API if conversion fails.
async function generateFromScannedPdf({ buffer, fromPage, toPage, totalPages, n, difficulty, subject, topic, gradeLevel, counts }) {
  const effectiveTo = Math.min(toPage, totalPages, fromPage + 4);
  const pageLabel   = `pages ${fromPage}–${effectiveTo}`;
  const opts        = { n, difficulty, subject, topic, gradeLevel, counts };

  let content;
  try {
    const { fromBuffer } = require('pdf2pic');
    const convert = fromBuffer(buffer, { density: 150, format: 'png', width: 1200, height: 1600 });

    const pageImages = [];
    for (let page = fromPage; page <= effectiveTo; page++) {
      const result = await convert(page, { responseType: 'base64' });
      if (result?.base64) pageImages.push(result.base64);
    }
    if (!pageImages.length) throw new Error('pdf2pic returned no images');

    console.log('[PDF] Vision: converted', pageImages.length, 'pages to PNG');
    content = [
      ...pageImages.map(b64 => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } })),
      { type: 'text', text: `Generate ${n} ${difficulty} exam questions from these ${pageImages.length} scanned page(s) (${pageLabel}).${topic ? ` Topic: ${topic}.` : ''}` },
    ];
  } catch (convErr) {
    console.log('[PDF] pdf2pic unavailable:', convErr.message, '→ Claude document API');
    content = [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') } },
      { type: 'text', text: `Generate ${n} ${difficulty} exam questions from ${pageLabel} of this scanned document.${topic ? ` Topic: ${topic}.` : ''}` },
    ];
  }
  return generateQuestions(content, opts);
}

// ── POST /api/v1/ai/generate ──────────────────────────────────────────────────
router.post('/generate', requireAuth, checkAiLimit, async (req, res, next) => {
  try {
    const { content, subject, topic, gradeLevel, difficulty = 'medium', count = 10 } = req.body;
    if (!content) return res.status(400).json({ error: 'validation_error', message: 'content is required.' });

    const counts = parseTypeCounts(req.body);
    const n      = counts ? counts.mcqCount + counts.saCount : Math.min(Math.max(parseInt(count) || 10, 1), 50);
    const questions = await generateQuestions(content, { n, difficulty, subject, topic, gradeLevel, counts });

    await incrementAiUsage(req.teacherId);
    const { rows } = await db.query('SELECT ai_usage_month FROM teachers WHERE id=$1', [req.teacherId]);
    const used = rows[0]?.ai_usage_month || 0;
    res.json({ questions, usage: { used, limit: req.aiRemaining !== undefined ? used + req.aiRemaining : null } });
  } catch (err) { next(err); }
});

// ── POST /api/v1/ai/import-pdf ────────────────────────────────────────────────
// mode=generate → one or more PDFs with per-file page ranges → generate N questions
// (no mode)     → single PDF → extract existing questions
router.post(
  '/import-pdf',
  requireAuth,
  checkAiLimit,
  upload.fields([{ name: 'file', maxCount: 1 }, { name: 'pdfs', maxCount: 3 }]),
  async (req, res, next) => {
    try {
      console.log('[PDF Import] mode:', req.body.mode, '| fields:', Object.keys(req.files || {}));

      if (req.body.mode === 'generate') {
        // Support both old single-file ('file') and new multi-file ('pdfs') clients
        const pdfFiles = req.files?.pdfs || req.files?.file || [];
        if (!pdfFiles.length) return res.status(400).json({ error: 'validation_error', message: 'No PDFs uploaded.' });

        const totalSize = pdfFiles.reduce((s, f) => s + f.size, 0);
        if (totalSize > 20 * 1024 * 1024) return res.status(400).json({ error: 'validation_error', message: 'Total PDF size must be under 20 MB.' });

        const { difficulty = 'medium', subject, topic, gradeLevel, instructions = '' } = req.body;
        const counts = parseTypeCounts(req.body);
        const n      = counts ? counts.mcqCount + counts.saCount : Math.min(Math.max(parseInt(req.body.count) || 10, 1), 50);
        const fromPages = req.body.fromPages ? JSON.parse(req.body.fromPages) : [parseInt(req.body.fromPage) || 1];
        const toPages   = req.body.toPages   ? JSON.parse(req.body.toPages)   : [parseInt(req.body.toPage)   || 999];

        console.log('[PDF Import] files:', pdfFiles.map(f => f.originalname), '| pages:', fromPages, '-', toPages);

        // Build combined Claude content from all PDFs
        const contentItems = [];
        const textSections = [];

        for (let i = 0; i < pdfFiles.length; i++) {
          const pdfFile  = pdfFiles[i];
          const fp       = parseInt(fromPages[i]) || 1;
          const tp       = parseInt(toPages[i])   || 999;

          const textScan  = await pdfParse(pdfFile.buffer);
          const isScanned = !textScan.text || textScan.text.trim().length < 100;
          console.log(`[PDF ${i + 1}/${pdfFiles.length}] "${pdfFile.originalname}" pages:${textScan.numpages} scanned:${isScanned}`);

          if (isScanned) {
            // Scanned PDF — send as Claude document (fallback handles page range via prompt)
            const base64 = pdfFile.buffer.toString('base64');
            contentItems.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } });
            contentItems.push({ type: 'text', text: `(Above document: "${pdfFile.originalname}", please focus on pages ${fp}–${Math.min(tp, textScan.numpages)})` });
          } else {
            // Text PDF — extract page range
            let currentPage = 0;
            const data = await pdfParse(pdfFile.buffer, {
              pagerender(pageData) {
                currentPage++;
                if (currentPage >= fp && currentPage <= tp) {
                  return pageData.getTextContent().then(tc => tc.items.map(it => it.str).join(' '));
                }
                return Promise.resolve('');
              },
            });
            let docText = data.text.trim();
            if (!docText) {
              const pages = data.text.split('\f');
              docText = pages.slice(fp - 1, tp).join('\n').trim() || data.text.trim();
            }
            if (docText) {
              textSections.push(`=== "${pdfFile.originalname}" (pages ${fp}–${Math.min(tp, data.numpages)}) ===\n${docText}`);
            }
          }
        }

        if (textSections.length) {
          contentItems.push({ type: 'text', text: textSections.join('\n\n') });
        }

        if (!contentItems.length) {
          return res.status(400).json({ error: 'validation_error', message: 'Could not extract content from the provided PDFs.' });
        }

        contentItems.push({
          type: 'text',
          text: `Based on all the document content above, generate ${n} ${difficulty} exam questions.${topic ? ` Topic: ${topic}.` : ''}${instructions ? ` Additional instructions: ${instructions}` : ''}`,
        });

        const questions = await generateQuestions(contentItems, { n, difficulty, subject, topic, gradeLevel, counts });

        await incrementAiUsage(req.teacherId);
        const { rows } = await db.query('SELECT ai_usage_month FROM teachers WHERE id=$1', [req.teacherId]);
        const used = rows[0]?.ai_usage_month || 0;
        return res.json({ questions, usage: { used, limit: req.aiRemaining !== undefined ? used + req.aiRemaining : null } });
      }

      // Extract mode (single PDF → find existing questions)
      const singleFile = req.files?.file?.[0];
      if (!singleFile) return res.status(400).json({ error: 'validation_error', message: 'No PDF uploaded.' });
      if (singleFile.size > 20 * 1024 * 1024) return res.status(400).json({ error: 'validation_error', message: 'PDF must be under 20 MB.' });

      const base64 = singleFile.buffer.toString('base64');
      const system  = `You are an expert at extracting exam questions from PDF documents.
Extract all questions from the document and return ONLY a valid JSON array with this structure:
[{
  "type": "mcq" | "short_answer",
  "stem": "question text",
  "options": [{"letter":"A","text":"..."},...],
  "answer": "A",
  "part": "Part 1",
  "partInstruction": "instruction text if present",
  "stimulus": {"type":"notice|sign|message|text","body":"stimulus text if present"}
}]
Preserve all stimulus/context boxes. No markdown. Just the JSON array.`;

      const aiRes = await callClaude([{
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } },
          { type: 'text', text: 'Extract all questions from this exam paper.' },
        ],
      }], system);

      const raw       = responseText(aiRes);
      const questions = salvageJSON(raw);

      await incrementAiUsage(req.teacherId);
      const { rows } = await db.query('SELECT ai_usage_month FROM teachers WHERE id=$1', [req.teacherId]);
      const used = rows[0]?.ai_usage_month || 0;
      res.json({ questions, usage: { used, limit: req.aiRemaining !== undefined ? used + req.aiRemaining : null } });
    } catch (err) { next(err); }
  }
);

// ── POST /api/v1/ai/from-image ────────────────────────────────────────────────
// Accepts up to 10 images (JPEG/PNG/WebP) or 1 PDF (treated as scanned).
router.post('/from-image', requireAuth, checkAiLimit, upload.array('images', 10), async (req, res, next) => {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'validation_error', message: 'No files uploaded.' });

    const IMAGE_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    const allowed     = [...IMAGE_TYPES, 'application/pdf'];

    for (const f of files) {
      if (!allowed.includes(f.mimetype))
        return res.status(400).json({ error: 'validation_error', message: `${f.originalname}: must be JPEG, PNG, WebP, or PDF.` });
      if (f.mimetype === 'application/pdf' && f.size > 10 * 1024 * 1024)
        return res.status(400).json({ error: 'validation_error', message: `${f.originalname}: PDF must be under 10 MB.` });
      if (f.mimetype !== 'application/pdf' && f.size > 2 * 1024 * 1024)
        return res.status(400).json({ error: 'validation_error', message: `${f.originalname}: image must be under 2 MB.` });
    }
    const totalSize = files.reduce((s, f) => s + f.size, 0);
    if (totalSize > 10 * 1024 * 1024)
      return res.status(400).json({ error: 'validation_error', message: 'Total size must be under 10 MB.' });

    const { subject, topic, gradeLevel, difficulty = 'medium', count = 10, instructions = '' } = req.body;
    const counts = parseTypeCounts(req.body);
    const n      = counts ? counts.mcqCount + counts.saCount : Math.min(Math.max(parseInt(count) || 10, 1), 50);

    // If any file is a PDF, route it through the scanned helper
    const pdfFile = files.find(f => f.mimetype === 'application/pdf');
    if (pdfFile) {
      const textScan  = await pdfParse(pdfFile.buffer);
      const questions = await generateFromScannedPdf({
        buffer: pdfFile.buffer,
        fromPage: 1, toPage: 5, totalPages: textScan.numpages,
        n, difficulty, subject, topic, gradeLevel, counts,
      });
      await incrementAiUsage(req.teacherId);
      const { rows } = await db.query('SELECT ai_usage_month FROM teachers WHERE id=$1', [req.teacherId]);
      const used = rows[0]?.ai_usage_month || 0;
      return res.json({ questions, isScanned: true, usage: { used, limit: req.aiRemaining !== undefined ? used + req.aiRemaining : null } });
    }

    // All images — send in one Claude Vision request
    const questions = await generateQuestions([
      ...files.map(f => ({ type: 'image', source: { type: 'base64', media_type: f.mimetype, data: f.buffer.toString('base64') } })),
      { type: 'text', text: `These are ${files.length} image(s) from a ${subject || 'subject'} resource. Generate ${n} ${difficulty} exam questions from the content across all these images.${topic ? ` Topic: ${topic}.` : ''}${instructions ? ` Additional instructions: ${instructions}` : ''}` },
    ], { n, difficulty, subject, topic, gradeLevel, counts });

    await incrementAiUsage(req.teacherId);
    const { rows } = await db.query('SELECT ai_usage_month FROM teachers WHERE id=$1', [req.teacherId]);
    const used = rows[0]?.ai_usage_month || 0;
    res.json({ questions, usage: { used, limit: req.aiRemaining !== undefined ? used + req.aiRemaining : null } });
  } catch (err) { next(err); }
});

// ── POST /api/v1/ai/import-paper ─────────────────────────────────────────────
// Convert a scanned/photographed exam paper into electronic GradiSpace questions.
// Pro+ only. Accepts up to 10 images (JPEG/PNG) and/or up to 3 PDFs.
router.post(
  '/import-paper',
  requireAuth,
  requirePlan('pro', 'school'),
  upload.fields([{ name: 'images', maxCount: 10 }, { name: 'pdfs', maxCount: 3 }]),
  async (req, res, next) => {
    try {
      const images = req.files?.images || [];
      const pdfs   = req.files?.pdfs   || [];
      if (!images.length && !pdfs.length) {
        return res.status(400).json({ error: 'validation_error', message: 'No files uploaded.' });
      }

      for (const f of images) {
        if (f.size > 2 * 1024 * 1024)
          return res.status(400).json({ error: 'validation_error', message: `${f.originalname}: images must be under 2 MB each.` });
      }

      const { subject = '', gradeLevel = '', instructions = '' } = req.body;
      const mq = parseInt(req.body.mcqCount) || 0;
      const sq = parseInt(req.body.saCount)  || 0;
      const countHint = (mq + sq) > 0
        ? `\nExpected question types: ${mq > 0 ? `${mq} MCQ` : ''}${mq > 0 && sq > 0 ? ' and ' : ''}${sq > 0 ? `${sq} short answer` : ''}. Prioritise these types when extracting.`
        : '';

      const system = `You are converting a physical exam paper into electronic format.
Your task is to EXTRACT and PRESERVE the exact questions from this exam paper.
Do NOT generate new questions — only extract what is already there.

Subject: ${subject || 'Not specified'}
Grade Level: ${gradeLevel || 'Not specified'}
Teacher instructions: ${instructions || 'None'}${countHint}

For each question found:
- Preserve the exact question text and numbering
- Identify the question type: "mcq" or "short_answer"
- Extract all answer options exactly as written
- If correct answers are visible on the paper, include them
- If it is a matching/grid question (e.g. "match the person to the statement"), convert each row to an individual MCQ where the column headers become the answer options (A, B, C...)
- Preserve any reading passages or stimulus blocks as a passage object linked to related questions
- Mark any question you are uncertain about with "_uncertain": true

Return ONLY a valid JSON array:
[{
  "type": "mcq",
  "stem": "exact question text",
  "options": [{"letter": "A", "text": "..."}, {"letter": "B", "text": "..."}, {"letter": "C", "text": "..."}],
  "answer": "A",
  "passage": {"title": "...", "text": "..."},
  "_uncertain": false
}]
Omit "passage" if not present. For short_answer omit "options". No markdown, no explanation, only the JSON array.`;

      const contentItems = [];

      for (const f of images) {
        const mt = f.mimetype === 'image/jpg' ? 'image/jpeg' : f.mimetype;
        contentItems.push({ type: 'image', source: { type: 'base64', media_type: mt, data: f.buffer.toString('base64') } });
      }

      for (const f of pdfs) {
        contentItems.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.buffer.toString('base64') } });
      }

      contentItems.push({ type: 'text', text: 'Extract all questions from this exam paper exactly as they appear. Return only the JSON array.' });

      const aiRes     = await callClaude([{ role: 'user', content: contentItems }], system);
      const raw       = responseText(aiRes);
      const questions = salvageJSON(raw);

      await incrementAiUsage(req.teacherId);
      const { rows } = await db.query('SELECT ai_usage_month FROM teachers WHERE id=$1', [req.teacherId]);
      const used = rows[0]?.ai_usage_month || 0;
      res.json({ questions, usage: { used, limit: null } });
    } catch (err) { next(err); }
  }
);

module.exports = router;
