// Purpose: Shared formal-letter PDF layout — one renderer for every LetterTemplate (built-in or
//   admin-created custom), same "one universal layout, only the data varies" approach
//   payslip-pdf.service.ts already uses for payslips.
// Responsibilities: Letterhead (logo/company name/address), Ref No + Date, title, addressee block, body
//   paragraphs, and a signature block (from the org's primary Authorized Signatory, if set).
import { Injectable } from '@nestjs/common';
import * as path from 'path';
import PDFDocument from 'pdfkit';
import { formatDateDisplay } from '../payroll/format-date';
import { attachWatermark } from '../common/pdf-watermark';
import { FONTS_DIR, ROBOTO_FILES } from '../common/fonts-dir';

// A rendered LetterTemplate — title/paragraphs are already {{placeholder}}-
// substituted by the time they get here (see LettersService). Each
// paragraph is plain text for a legacy/LetterOverride body, or may carry
// inline <b>/<strong>/<i>/<em>/<u> tags (see rich-text-blocks.ts /
// rich-text-sanitizer.ts) for a template body written with the Letter
// Templates rich-text editor — parseInlineRuns() below interprets those.
export interface LetterContent {
  title: string;
  paragraphs: string[];
}

interface InlineRun {
  text: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
}

const INLINE_TAG_RE = /<\/?(b|strong|i|em|u)>/gi;

// Splits one paragraph string into runs of consistently-formatted text —
// a plain paragraph (the common case, and the entire legacy behavior)
// yields exactly one unformatted run, so its render path below is
// byte-identical to before inline formatting existed.
function parseInlineRuns(paragraph: string): InlineRun[] {
  const runs: InlineRun[] = [];
  let bold = 0;
  let italic = 0;
  let underline = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  INLINE_TAG_RE.lastIndex = 0;
  while ((match = INLINE_TAG_RE.exec(paragraph))) {
    const text = paragraph.slice(lastIndex, match.index);
    if (text) {
      runs.push({
        text,
        bold: bold > 0,
        italic: italic > 0,
        underline: underline > 0,
      });
    }
    lastIndex = INLINE_TAG_RE.lastIndex;
    const closing = match[0].startsWith('</');
    const delta = closing ? -1 : 1;
    const tag = match[1].toLowerCase();
    if (tag === 'b' || tag === 'strong') bold = Math.max(0, bold + delta);
    else if (tag === 'i' || tag === 'em') italic = Math.max(0, italic + delta);
    else if (tag === 'u') underline = Math.max(0, underline + delta);
  }
  const tail = paragraph.slice(lastIndex);
  if (tail) {
    runs.push({
      text: tail,
      bold: bold > 0,
      italic: italic > 0,
      underline: underline > 0,
    });
  }
  return runs.length
    ? runs
    : [{ text: paragraph, bold: false, italic: false, underline: false }];
}

const PAGE_W = 595.28; // A4 portrait, points
const MARGIN = 56;
const CONTENT_W = PAGE_W - MARGIN * 2;
// The tallest a header / footer strip may be on the page (points); a taller image is scaled down to fit.
const HEADER_MAX_H = 170;
const FOOTER_MAX_H = 120;

// Roboto, not pdfkit's standard Helvetica — Helvetica's WinAnsi encoding has no ₹ (Indian Rupee) glyph at all
// (Salary Certificate/Full & Final Settlement both print currency amounts). The bundled Roboto is the full font
// (the earlier .woff files were a subset with no ₹, so amounts still lost the symbol); see common/fonts-dir.ts.
function registerFonts(doc: PDFKit.PDFDocument): void {
  doc.registerFont(
    'Letter-Regular',
    path.join(FONTS_DIR, ROBOTO_FILES.regular),
  );
  doc.registerFont('Letter-Bold', path.join(FONTS_DIR, ROBOTO_FILES.bold));
  doc.registerFont('Letter-Italic', path.join(FONTS_DIR, ROBOTO_FILES.italic));
}

const INK_900 = '#14161d';
const INK_600 = '#4c5262';
const INK_400 = '#98a1b3';
const BORDER = '#dfe2e8';

export interface LetterPdfInput {
  content: LetterContent;
  documentNumber: string;
  // YYYY-MM-DD, already the day in the organisation's time zone (see letter-date.ts): printed as it is, never converted.
  issueDate: string;
  companyName: string;
  companyAddress: string;
  companyLogoBuffer: Buffer | null;
  // true (Offer/Appointment/Relieving/FnF — body opens "Dear X,") renders a
  // "To," addressee block above the body; false (Experience Letter/
  // Certificate, Salary Certificate — body opens "This is to certify...")
  // renders "To Whomsoever It May Concern" instead, since those documents
  // are inherently generic (fine for the employee to carry to any third
  // party), not addressed to the employee as a recipient.
  addressedToEmployee: boolean;
  employeeName: string;
  employeeIdLabel: string;
  signatoryName: string | null;
  signatoryDesignation: string | null;
  signatureBuffer: Buffer | null;
  // Organization Settings > Branding > "Watermark this logo on generated
  // documents" — see common/pdf-watermark.ts.
  watermarkEnabled: boolean;
  // Organization Settings > Branding > Letter header / footer images: full-width A4 strips drawn at the top and the
  // bottom of every page, so the body text only ever uses the space between them. null = the built-in header (logo,
  // name, address, rule) is drawn / no footer strip.
  letterHeaderBuffer?: Buffer | null;
  letterFooterBuffer?: Buffer | null;
  // The employee's approval of the letter, signed in the app: drawn (image) or typed (name only). Printed under the company's
  // signature with the time and device it was signed on, so the signed copy is a record in itself.
  employeeSignature?: {
    name: string;
    signedAt: Date;
    imageBuffer?: Buffer | null;
    ip?: string | null;
    device?: string | null;
  } | null;
}

@Injectable()
export class LetterPdfService {
  render(input: LetterPdfInput): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      // How tall each strip is on the page (the image scaled to the page width, within a cap), and so how much room
      // the body gives up at the top and the bottom. An unreadable image is ignored and the page keeps its defaults.
      const measure = (buf: Buffer | null | undefined, cap: number) => {
        if (!buf) return null;
        try {
          const probe = new PDFDocument({ size: 'A4' });
          const img = (
            probe as unknown as {
              openImage: (b: Buffer) => { width: number; height: number };
            }
          ).openImage(buf);
          probe.end();
          const height = Math.min(cap, (img.height * PAGE_W) / img.width);
          return { buf, height };
        } catch {
          return null;
        }
      };
      const header = measure(input.letterHeaderBuffer, HEADER_MAX_H);
      const footer = measure(input.letterFooterBuffer, FOOTER_MAX_H);
      const doc = new PDFDocument({
        size: 'A4',
        margins: {
          top: header ? header.height + 18 : MARGIN,
          bottom: footer ? footer.height + 14 : MARGIN,
          left: MARGIN,
          right: MARGIN,
        },
      });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      registerFonts(doc);
      // The header and footer strips go on every page: the first now, later ones as they are added.
      const drawStrips = () => {
        try {
          if (header) {
            doc.image(header.buf, 0, 0, {
              fit: [PAGE_W, header.height],
              align: 'center',
            });
          }
          if (footer) {
            doc.image(footer.buf, 0, doc.page.height - footer.height, {
              fit: [PAGE_W, footer.height],
              align: 'center',
              valign: 'bottom',
            });
          }
        } catch {
          // A format pdfkit cannot draw: the page simply has no strip.
        }
      };
      if (header || footer) {
        drawStrips();
        doc.on('pageAdded', drawStrips);
      }
      if (input.watermarkEnabled) attachWatermark(doc, input.companyLogoBuffer);

      // Built-in letterhead (logo, name, address, rule) - only when no header image has been uploaded.
      let headerY = header ? doc.page.margins.top : 40;
      const logoSize = 40;
      if (!header && input.companyLogoBuffer) {
        try {
          doc.image(input.companyLogoBuffer, MARGIN, headerY, {
            fit: [logoSize, logoSize],
          });
        } catch {
          // Unsupported image format (e.g. an SVG company logo) — continue without it.
        }
      }
      if (!header) {
        const textX = input.companyLogoBuffer ? MARGIN + logoSize + 12 : MARGIN;
        doc.font('Letter-Bold').fontSize(14).fillColor(INK_900);
        doc.text(input.companyName, textX, headerY, {
          width: CONTENT_W - (textX - MARGIN),
        });
        if (input.companyAddress) {
          doc.font('Letter-Regular').fontSize(8.5).fillColor(INK_600);
          doc.text(input.companyAddress, textX, doc.y + 2, {
            width: CONTENT_W - (textX - MARGIN),
          });
        }
        headerY = Math.max(doc.y, headerY + logoSize) + 14;

        doc
          .moveTo(MARGIN, headerY)
          .lineTo(MARGIN + CONTENT_W, headerY)
          .strokeColor(BORDER)
          .stroke();
        headerY += 20;
      }

      // Ref No / Date, right-aligned
      doc.font('Letter-Regular').fontSize(9).fillColor(INK_600);
      doc.text(`Ref No: ${input.documentNumber}`, MARGIN, headerY, {
        width: CONTENT_W,
        align: 'right',
      });
      doc.text(
        `Date: ${formatDateDisplay(input.issueDate)}`,
        MARGIN,
        doc.y + 2,
        { width: CONTENT_W, align: 'right' },
      );

      // Title
      doc.moveDown(1.5);
      doc.font('Letter-Bold').fontSize(15).fillColor(INK_900);
      doc.text(input.content.title, MARGIN, doc.y, {
        width: CONTENT_W,
        align: 'center',
      });
      doc.moveDown(1.2);

      // Addressee
      doc.font('Letter-Regular').fontSize(10.5).fillColor(INK_900);
      if (input.addressedToEmployee) {
        doc.text('To,', MARGIN, doc.y, { width: CONTENT_W });
        doc
          .font('Letter-Bold')
          .text(input.employeeName, MARGIN, doc.y, { width: CONTENT_W });
        doc.font('Letter-Regular').fontSize(9).fillColor(INK_600);
        doc.text(input.employeeIdLabel, MARGIN, doc.y, { width: CONTENT_W });
        doc.moveDown(1);
      } else {
        doc.font('Letter-Bold').fontSize(10.5);
        doc.text('To Whomsoever It May Concern', MARGIN, doc.y, {
          width: CONTENT_W,
          align: 'center',
        });
        doc.moveDown(1);
      }

      // Body — each paragraph may carry inline bold/italic/underline runs
      // (see parseInlineRuns above); a plain paragraph (every pre-existing
      // template, and every LetterOverride) takes the single-run branch,
      // which calls doc.text() with the exact same arguments as before.
      doc.font('Letter-Regular').fontSize(10.5).fillColor(INK_900);
      input.content.paragraphs.forEach((p) => {
        const runs = parseInlineRuns(p);
        if (
          runs.length === 1 &&
          !runs[0].bold &&
          !runs[0].italic &&
          !runs[0].underline
        ) {
          doc.font('Letter-Regular');
          doc.text(runs[0].text, MARGIN, doc.y, {
            width: CONTENT_W,
            align: 'left',
            lineGap: 3,
          });
        } else {
          runs.forEach((run, idx) => {
            doc.font(
              run.bold
                ? 'Letter-Bold'
                : run.italic
                  ? 'Letter-Italic'
                  : 'Letter-Regular',
            );
            const opts = {
              width: CONTENT_W,
              align: 'left' as const,
              lineGap: 3,
              underline: run.underline,
              continued: idx < runs.length - 1,
            };
            if (idx === 0) doc.text(run.text, MARGIN, doc.y, opts);
            else doc.text(run.text, opts);
          });
        }
        doc.moveDown(0.8);
      });

      // Signature block — only when the org has an Authorized Signatory
      // set; otherwise the letter still stands (a document number +
      // letterhead is still a real, traceable document), it just has no
      // signature image.
      doc.moveDown(1.5);
      // Keep the whole block together and clear of the bottom margin: measure
      // it, and start a new page if it would not fit. Everything inside is
      // placed from explicit offsets (not fixed moveDown steps) so the name
      // can never land on top of the signature image.
      const SIG_H = 40;
      const blockHeight =
        14 + // "For <company>,"
        6 +
        SIG_H +
        8 +
        14 + // name
        (input.signatoryName && input.signatoryDesignation ? 12 : 0);
      const bottomLimit = doc.page.height - doc.page.margins.bottom;
      if (doc.y + blockHeight > bottomLimit) doc.addPage();
      doc.font('Letter-Regular').fontSize(10.5).fillColor(INK_900);
      doc.text(`For ${input.companyName},`, MARGIN, doc.y, {
        width: CONTENT_W,
      });
      const sigTop = doc.y + 6;
      if (input.signatureBuffer) {
        try {
          doc.image(input.signatureBuffer, MARGIN, sigTop, {
            fit: [110, SIG_H],
          });
        } catch {
          // unreadable image — leave the space blank, the letter still stands
        }
      }
      doc.y = sigTop + SIG_H + 8;
      if (input.signatoryName) {
        doc.font('Letter-Bold').fontSize(10).fillColor(INK_900);
        doc.text(input.signatoryName, MARGIN, doc.y, { width: CONTENT_W });
        if (input.signatoryDesignation) {
          doc.font('Letter-Regular').fontSize(9).fillColor(INK_400);
          doc.text(input.signatoryDesignation, MARGIN, doc.y, {
            width: CONTENT_W,
          });
        }
      } else {
        doc.font('Letter-Regular').fontSize(9).fillColor(INK_400);
        doc.text('Authorized Signatory', MARGIN, doc.y, { width: CONTENT_W });
      }

      if (input.employeeSignature) {
        const sig = input.employeeSignature;
        const ACCEPT_H = 120;
        if (doc.y + ACCEPT_H > doc.page.height - doc.page.margins.bottom) doc.addPage();
        doc.moveDown(1.2);
        const ruleY = doc.y;
        doc.moveTo(MARGIN, ruleY).lineTo(MARGIN + CONTENT_W, ruleY).lineWidth(0.5).strokeColor(BORDER).stroke();
        doc.font('Letter-Regular').fontSize(9).fillColor(INK_400);
        doc.text('Accepted and signed electronically by the employee', MARGIN, ruleY + 8, { width: CONTENT_W });
        const signTop = doc.y + 6;
        if (sig.imageBuffer) {
          try {
            doc.image(sig.imageBuffer, MARGIN, signTop, { fit: [140, 44] });
          } catch {
            doc.font('Letter-Bold').fontSize(16).fillColor(INK_900);
            doc.text(sig.name, MARGIN, signTop, { width: CONTENT_W });
          }
        } else {
          doc.font('Letter-Bold').fontSize(16).fillColor(INK_900);
          doc.text(sig.name, MARGIN, signTop, { width: CONTENT_W });
        }
        doc.y = signTop + 48;
        doc.font('Letter-Bold').fontSize(10).fillColor(INK_900);
        doc.text(sig.name, MARGIN, doc.y, { width: CONTENT_W });
        doc.font('Letter-Regular').fontSize(8.5).fillColor(INK_400);
        const when = sig.signedAt.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
        doc.text(`Signed ${when}${sig.ip ? ` - IP ${sig.ip}` : ''}${sig.device ? ` - ${sig.device.slice(0, 80)}` : ''}`, MARGIN, doc.y, { width: CONTENT_W });
      }

      doc.end();
    });
  }
}
