export function redactSensitiveText(text: string, companyBins: readonly string[]): string {
  return text.replace(/(?<!\d)\d{12}(?!\d)/g, (value) => companyBins.includes(value) ? value : "█".repeat(value.length))
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, (value) => "█".repeat(value.length))
    .replace(/(?:\+7|8)[ ()-]*\d{3}[ ()-]*\d{3}[ ()-]*\d{2}[ ()-]*\d{2}(?!\d)/g, (value) => "█".repeat(value.length));
}
