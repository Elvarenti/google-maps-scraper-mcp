const FORMULA_START = ['=', '+', '-', '@', '\t', '\r', '\n', '＝', '＋', '－', '＠'];
const PLAIN_NUMBER = /^[+-]?[0-9]+(\.[0-9]+)?$/;

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value) && value.every((item) => item === null || typeof item !== 'object')) {
    return value.join('; ');
  }
  if (typeof value === 'object') return JSON.stringify(value);
  const text = String(value);
  // Spreadsheet apps execute cells that start like a formula; scraped text must stay text.
  if (typeof value === 'string' && FORMULA_START.some((start) => text.startsWith(start)) && !PLAIN_NUMBER.test(text)) {
    return `'${text}`;
  }
  return text;
}

function quote(text) {
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Converts an array of flat-ish objects to CSV; columns are the keys in order of first appearance. */
export function toCsv(rows) {
  const columns = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) columns.push(key);
    }
  }
  if (!columns.length) return '';
  const lines = [columns.map(quote).join(',')];
  for (const row of rows) lines.push(columns.map((column) => quote(cellText(row[column]))).join(','));
  return `${lines.join('\r\n')}\r\n`;
}
