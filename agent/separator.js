// The sheet printed in front of every order so stacks from the queue can be told apart.
// It carries only the order code and the size of the order: no name, email, phone or place, so it is safe to
// leave in the tray or the bin. Built by hand as a one-page A4 PDF, so no tools or libraries are needed.

const WIDTH = 595;
const HEIGHT = 842;

function clean(text, pattern) {
  return String(text ?? "").replace(pattern, "");
}

// Helvetica-Bold glyph widths (per 1000 em) for the characters the sheet uses, so lines can be centred.
const WIDTHS = {
  " ": 278, "-": 333, ".": 278, ",": 278,
  A: 722, B: 722, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 556, K: 722, L: 611, M: 833,
  N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  a: 556, b: 611, c: 556, d: 611, e: 556, f: 333, g: 611, h: 611, i: 278, j: 278, k: 556, l: 278, m: 889,
  n: 611, o: 611, p: 611, q: 611, r: 389, s: 556, t: 333, u: 611, v: 556, w: 778, x: 556, y: 556, z: 500
};

function textLine(text, size, y) {
  const units = [...text].reduce((sum, char) => sum + (WIDTHS[char] ?? (/[0-9]/.test(char) ? 556 : 600)), 0);
  const x = Math.max(30, Math.round((WIDTH - (units * size) / 1000) / 2));
  return `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET`;
}

// Returns the PDF as a Buffer. orderCode and the counts are cleaned, so nothing odd can end up in the file.
export function separatorPdf({ orderCode, copies, pages }) {
  const code = clean(orderCode, /[^A-Za-z0-9-]/g).toUpperCase().slice(0, 12) || "ORDER";
  const copyCount = Number.isInteger(copies) && copies > 0 ? copies : null;
  const pageCount = Number.isInteger(pages) && pages > 0 ? pages : null;
  const size = copyCount && pageCount
    ? `${copyCount} ${copyCount === 1 ? "copy" : "copies"} x ${pageCount} ${pageCount === 1 ? "page" : "pages"}`
    : copyCount ? `${copyCount} ${copyCount === 1 ? "copy" : "copies"}` : "";

  const content = [
    "0 g 40 640 515 8 re f",
    textLine("ORDER", 28, 580),
    textLine(code, 76, 480),
    ...(size ? [textLine(size, 34, 410)] : []),
    "0 g 40 350 515 8 re f"
  ].join("\n");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${WIDTH} ${HEIGHT}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}
