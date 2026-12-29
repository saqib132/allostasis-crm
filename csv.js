// One CSV writer for every export, so quoting, the Excel formula guard and the download work the same everywhere.
// columns: [[header, row => value], ...]. To add a column to an export, add one pair.

// Cells starting with = + - @ would run as formulas in Excel/Sheets, so prefix them with a quote.
export function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(columns, rows) {
  const head = columns.map(([h]) => csvCell(h)).join(',');
  const lines = rows.map(r => columns.map(([, get]) => csvCell(get(r))).join(','));
  return '\ufeff' + [head, ...lines].join('\r\n'); // \ufeff makes Excel read accents and emoji correctly
}

export function downloadCsv(filename, columns, rows) {
  const blob = new Blob([toCsv(columns, rows)], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `${filename}-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
