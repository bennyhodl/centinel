/**
 * Rows of an RFC 4180 CSV: commas inside quotes, doubled quotes, and newlines inside a
 * quoted field all stay in their cell. A trailing newline does not add an empty row.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  const len = text.length
  let row: string[] = []
  let i = 0
  let fieldStart = 0
  let cell = ''
  let hasCell = false
  let quoted = false

  while (i < len) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        cell += text.slice(fieldStart, i)
        if (text[i + 1] === '"') {
          cell += '"'
          i += 2
          fieldStart = i
        } else {
          quoted = false
          i++
          fieldStart = i
        }
      } else {
        i++
      }
    } else if (ch === '"') {
      cell += text.slice(fieldStart, i)
      quoted = true
      hasCell = true
      i++
      fieldStart = i
    } else if (ch === ',') {
      row.push(cell + text.slice(fieldStart, i))
      cell = ''
      hasCell = true
      i++
      fieldStart = i
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell + text.slice(fieldStart, i))
      rows.push(row)
      row = []
      cell = ''
      hasCell = false
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1
      fieldStart = i
    } else {
      hasCell = true
      i++
    }
  }
  if (hasCell || row.length || fieldStart < len) {
    row.push(cell + text.slice(fieldStart, len))
    rows.push(row)
  }
  return rows
}
