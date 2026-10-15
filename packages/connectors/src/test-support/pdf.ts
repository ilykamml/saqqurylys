/** Authored one-page PDF with an optional unused stream; large cases commit no binary fixture. */
export function pdfFixture(text: string, paddingBytes = 0): Buffer {
  const content = `BT /F1 12 Tf 36 760 Td (${text.replace(/[\\()]/gu, "\\$&")}) Tj ET`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`];
  const chunks = [Buffer.from("%PDF-1.4\n")];
  const offsets = [0];
  let size = chunks[0]!.length;
  for (const [index, object] of objects.entries()) {
    offsets.push(size);
    const bytes = Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`);
    chunks.push(bytes); size += bytes.length;
  }
  if (paddingBytes) {
    offsets.push(size);
    const opening = Buffer.from(`6 0 obj\n<< /Length ${paddingBytes} >>\nstream\n`);
    const closing = Buffer.from("\nendstream\nendobj\n");
    chunks.push(opening, Buffer.alloc(paddingBytes), closing);
    size += opening.length + paddingBytes + closing.length;
  }
  chunks.push(Buffer.from(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF`));
  return Buffer.concat(chunks);
}
