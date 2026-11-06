// Table/list extraction: the page collects raw cells (including rowSpan and
// colSpan), and these pure helpers expand them into a rectangular grid so a
// merged cell is not silently dropped. CSV escaping lives here too so the
// extension and tests share one implementation.

function cellText(value) {
  return String(value ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export function gridFromCells(rows = []) {
  const grid = []
  const maxColumns = 200
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : []
    if (!grid[rowIndex]) grid[rowIndex] = []
    let column = 0
    for (const cell of row) {
      while (grid[rowIndex][column] !== undefined) column += 1
      const rowSpan = Math.max(1, Math.min(1000, Number(cell?.rowSpan) || 1))
      const colSpan = Math.max(1, Math.min(maxColumns, Number(cell?.colSpan) || 1))
      const text = cellText(cell?.text)
      for (let r = 0; r < rowSpan; r += 1) {
        const targetRow = rowIndex + r
        if (!grid[targetRow]) grid[targetRow] = []
        for (let c = 0; c < colSpan; c += 1) {
          const targetColumn = column + c
          if (targetColumn >= maxColumns) break
          if (grid[targetRow][targetColumn] === undefined) {
            grid[targetRow][targetColumn] = r === 0 && c === 0 ? text : ""
          }
        }
      }
      column += colSpan
    }
  }
  // Normalize ragged rows to the widest row so callers get a real matrix.
  const width = grid.reduce((max, row) => Math.max(max, row?.length || 0), 0)
  return grid.map((row) => {
    const normalized = []
    for (let index = 0; index < width; index += 1) {
      normalized.push(row?.[index] === undefined ? "" : row[index])
    }
    return normalized
  })
}

export function tableToMatrix(table = {}) {
  const headerRows = Array.isArray(table.headerRows) ? table.headerRows : []
  const bodyRows = Array.isArray(table.rows) ? table.rows : []
  const headerGrid = gridFromCells(headerRows)
  const bodyGrid = gridFromCells(bodyRows)
  const allRows = [...headerGrid, ...bodyGrid]
  const width = allRows.reduce((max, row) => Math.max(max, row.length), 0)
  if (!width) {
    return { title: cellText(table.title), columns: [], rows: [], rowCount: 0, columnCount: 0 }
  }
  const columns = (headerGrid[0] || []).map((value, index) => value || `column_${index + 1}`)
  while (columns.length < width) columns.push(`column_${columns.length + 1}`)
  const rows = bodyGrid.map((row) => {
    const padded = []
    for (let index = 0; index < width; index += 1) padded.push(row[index] ?? "")
    return padded
  })
  return {
    title: cellText(table.title),
    columns: columns.slice(0, width),
    rows,
    rowCount: rows.length,
    columnCount: width,
    mergedCells: Number(table.mergedCells) || 0,
    source: table.source || null,
  }
}

export function tablesToCsv(tables = []) {
  const sections = []
  for (const table of tables) {
    if (!table.columns?.length) continue
    const lines = []
    if (table.title) lines.push(csvRow([table.title]))
    lines.push(csvRow(table.columns))
    for (const row of table.rows) lines.push(csvRow(row))
    sections.push(lines.join("\r\n"))
  }
  return sections.join("\r\n\r\n")
}

export function csvRow(values = []) {
  return values.map(csvCell).join(",")
}

export function csvCell(value) {
  const text = String(value ?? "")
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

export function summarizeTables(tables = []) {
  return {
    tableCount: tables.length,
    rowCount: tables.reduce((sum, table) => sum + (table.rowCount || 0), 0),
    columnCount: tables.reduce((max, table) => Math.max(max, table.columnCount || 0), 0),
  }
}
