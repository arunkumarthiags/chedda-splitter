// CSV quotes protect field boundaries; a leading apostrophe keeps spreadsheet
// programs from evaluating user text as a formula when the CSV is opened.
export function quoteCsvText(value: string): string {
  const startsWithFormula = /^[\s\u0000-\u001f]*[=+@\-＝＋＠－]/.test(value);
  const startsWithControl = /^[\u0000-\u001f]/.test(value);
  const text = startsWithFormula || startsWithControl ? "'" + value : value;
  return '"' + text.replace(/"/g, '""') + '"';
}
