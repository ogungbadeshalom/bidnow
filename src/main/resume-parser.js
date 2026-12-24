'use strict';

/**
 * Standalone resume parser: extracts profile fields from a PDF, DOCX or TXT
 * resume file. Pure module — no pipeline/LLM coupling, no network access.
 *
 * parseResume(filePath) returns:
 *   { fullName, email, phone, location, experienceSummary, skills[], error? }
 *
 * Missing fields come back as '' / []. A corrupt, empty or unreadable file
 * yields the empty result (with an `error` message) — it never throws.
 */

const fs = require('node:fs/promises');
const path = require('node:path');

const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const PHONE_RE = /(\+?\d{1,3}[\s.-]?)?(\(\d{2,4}\)[\s.-]?)?\d{3}[\s.-]?\d{4}/;

const SECTION_HEADINGS = new Set([
  'summary', 'profile', 'objective', 'skills', 'experience', 'work experience',
  'employment', 'education', 'projects', 'certifications', 'contact', 'about',
]);

/** Section headings whose content feeds the experience summary. */
const EXPERIENCE_HEADINGS = new Set(['experience', 'work experience', 'employment']);

/**
 * Lines that look like a person's name: 2–4 short words, letters only,
 * not a heading or a contact detail. Letter classes are Unicode-aware so
 * accented names (José García, Müller, …) are accepted too (issue #100).
 */
function isNameLike(line) {
  if (line.length > 40 || /\d|@|https?:|:/i.test(line)) return false;
  const words = line.split(/\s+/);
  if (words.length < 2 || words.length > 4) return false;
  return words.every((w) => /^[\p{Lu}][\p{L}'’.-]*$/u.test(w) || /^[\p{Lu}.]$/u.test(w));
}

function isSectionHeading(line) {
  const l = line.replace(/[:•|]+$/, '').trim();
  return SECTION_HEADINGS.has(l.toLowerCase());
}

/** Extract the text of the section following `headingRe`, or null. */
function extractSection(lines, headingRe) {
  const idx = lines.findIndex((l) => headingRe.test(l.replace(/[:]+$/, '').trim()));
  if (idx === -1) return null;
  const out = [];
  for (let i = idx + 1; i < lines.length; i++) {
    if (isSectionHeading(lines[i])) break;
    out.push(lines[i]);
  }
  return out.filter(Boolean);
}

function extractEmail(lines) {
  const m = lines.join(' ').match(EMAIL_RE);
  return m ? m[0] : '';
}

function extractPhone(lines) {
  // look at the header (first 5 lines) to avoid matching years/dates in body
  const m = lines.slice(0, 5).join(' ').match(PHONE_RE);
  if (!m) return '';
  return m[0].trim();
}

function extractFullName(lines) {
  for (let i = 0; i < Math.min(lines.length, 6); i++) {
    const line = lines[i].trim();
    if (!line || isSectionHeading(line)) continue;
    if (isNameLike(line)) return line;
  }
  return '';
}

function extractLocation(lines) {
  // "Location: X" label first
  const labeled = lines.find((l) => /^location\s*:\s*(.+)/i.test(l));
  if (labeled) return labeled.replace(/^location\s*:\s*/i, '').trim();
  // "City, ST" pattern in the header
  const m = lines.slice(0, 6).join(' ').match(/\b([A-Z][a-zA-Z.' -]+,\s*[A-Z]{2})\b/);
  return m ? m[1].trim() : '';
}

function extractSkills(lines) {
  const section = extractSection(lines, /^skills$/i);
  if (!section) return [];
  const skills = [];
  for (const line of section) {
    const cleaned = line.replace(/^[•\-*\s]+/, '');
    for (const item of cleaned.split(/[,;|•]+/)) {
      const s = item.trim();
      if (s && s.length <= 60 && !skills.includes(s)) skills.push(s);
    }
  }
  return skills;
}

function extractExperienceSummary(lines) {
  const section = EXPERIENCE_HEADINGS.size
    ? extractSection(lines, /^(work experience|experience|employment)$/i)
    : null;
  if (!section) return '';
  // most recent role = first entries of the section; take first 1-2 lines
  const summary = section
    .map((l) => l.replace(/^[•\-*\s]+/, '').trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' ');
  return summary.length > 300 ? `${summary.slice(0, 297)}...` : summary;
}

function emptyResult() {
  return { fullName: '', email: '', phone: '', location: '', experienceSummary: '', skills: [] };
}

/** Pull non-empty extracted fields into the result. */
function extractFields(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const r = emptyResult();
  r.fullName = extractFullName(lines);
  r.email = extractEmail(lines);
  r.phone = extractPhone(lines);
  r.location = extractLocation(lines);
  r.skills = extractSkills(lines);
  r.experienceSummary = extractExperienceSummary(lines);
  return r;
}

async function extractText(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') {
    const { PDFParse } = require('pdf-parse');
    const data = await fs.readFile(filePath);
    const parser = new PDFParse({ data: new Uint8Array(data) });
    try {
      const result = await parser.getText();
      return result.text;
    } finally {
      await parser.destroy();
    }
  }
  if (ext === '.docx') {
    const mammoth = require('mammoth');
    const { value } = await mammoth.extractRawText({ path: filePath });
    return value;
  }
  // .txt and everything else: treat as plain text
  return fs.readFile(filePath, 'utf8');
}

/**
 * Parse a resume file into profile fields.
 * @param {string} filePath absolute or relative path to a PDF/DOCX/TXT resume
 * @returns {Promise<{ fullName: string, email: string, phone: string,
 *   location: string, experienceSummary: string, skills: string[], error?: string }>}
 */
async function parseResume(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { ...emptyResult(), error: 'No file path provided' };
  }
  let text;
  try {
    text = await extractText(filePath);
  } catch (err) {
    // MODULE_NOT_FOUND from a missing pdf-parse/mammoth install is a setup
    // problem, not a corrupt-resume problem — surface it loudly instead of
    // masquerading as a parse failure.
    if (err.code === 'MODULE_NOT_FOUND') {
      const mod = /Cannot find module '([^']+)'/.exec(err.message)?.[1] || err.message;
      return {
        ...emptyResult(),
        error: `Resume parser dependency not installed: ${mod}. Run "npm install" and try again.`,
      };
    }
    return { ...emptyResult(), error: `Could not read resume: ${err.message}` };
  }
  if (!text || !text.trim()) {
    return { ...emptyResult(), error: 'Resume file is empty or unreadable' };
  }
  return extractFields(text);
}

module.exports = { parseResume };
