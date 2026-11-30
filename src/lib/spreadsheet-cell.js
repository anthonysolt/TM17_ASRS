// Spreadsheet apps (Excel, Sheets, Numbers) may run a cell that starts with
// = + - @ or a tab / carriage return as a formula, e.g.
// =HYPERLINK("https://evil.example", "Click"). Exported cells can contain
// anonymous survey answers, so such values get a leading apostrophe. That
// forces the cell to be text; when a CSV is opened, the apostrophe may be
// visible.
const FORMULA_START = /^[=+\-@\t\r]/;
// Plain numbers such as -5, +2.5 or -10% are safe and stay numbers.
const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?%?$/;

/** The value as text that a spreadsheet will not run as a formula. */
export function neutralizeSpreadsheetCell(value) {
  const text = value == null ? '' : String(value);
  return FORMULA_START.test(text) && !PLAIN_NUMBER.test(text) ? `'${text}` : text;
}
