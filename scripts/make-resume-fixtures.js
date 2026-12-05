'use strict';

/**
 * Generates the resume parser test fixtures under tests/fixtures/:
 *  - sample-resume.pdf  (via pdf-lib)
 *  - sample-resume.docx (via docx)
 *  - sample-resume.txt
 *  - corrupt-resume.pdf (truncated bytes)
 * Run: node scripts/make-resume-fixtures.js
 */

const fs = require('node:fs/promises');
const path = require('node:path');

const RESUME_TEXT = `Jordan A. Reyes
jordan.reyes@example.com | +1 (415) 555-0134
San Francisco, CA

SUMMARY
Software engineer with 6 years of experience building web applications.

SKILLS
JavaScript, TypeScript, React, Node.js, Playwright, SQL

EXPERIENCE
Senior Software Engineer, Acme Corp (2021 - Present)
- Led migration of checkout flow, cutting drop-off by 12%.
- Built automated test suite with Playwright.

Software Engineer, Globex (2018 - 2021)
- Shipped customer dashboard used by 40k users.
`;

async function makePdf(outPath) {
  const { PDFDocument, StandardFonts } = require('pdf-lib');
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const lines = RESUME_TEXT.split('\n');
  let y = 800;
  for (const line of lines) {
    page.drawText(line, { x: 50, y, size: 11, font });
    y -= 16;
  }
  const bytes = await pdf.save();
  await fs.writeFile(outPath, bytes);
}

async function makeDocx(outPath) {
  const { Document, Packer, Paragraph, TextRun } = require('docx');
  const doc = new Document({
    sections: [{
      children: RESUME_TEXT.split('\n').map((line) => new Paragraph({ children: [new TextRun(line)] })),
    }],
  });
  const buffer = await Packer.toBuffer(doc);
  await fs.writeFile(outPath, buffer);
}

async function main() {
  const dir = path.join(__dirname, '..', 'tests', 'fixtures');
  await makePdf(path.join(dir, 'sample-resume.pdf'));
  await makeDocx(path.join(dir, 'sample-resume.docx'));
  await fs.writeFile(path.join(dir, 'sample-resume.txt'), RESUME_TEXT, 'utf8');
  // corrupt PDF: valid header, truncated body
  const full = await fs.readFile(path.join(dir, 'sample-resume.pdf'));
  await fs.writeFile(path.join(dir, 'corrupt-resume.pdf'), full.subarray(0, Math.floor(full.length / 2)));
  console.log('fixtures written to', dir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
