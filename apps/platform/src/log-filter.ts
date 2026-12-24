export type LogFilter = {
  column: string
  operator: 'eq' | 'in' | 'neq' | 'ilike' | 'not.ilike'
  value: string
}
export function matchesLogFilters(
  row: Record<string, unknown>,
  filters: readonly LogFilter[],
  exclude?: string
) {
  const columns = new Set(filters.map((filter) => filter.column))
  for (const column of columns) {
    if (column === exclude) continue
    const value = String(row[column] ?? '')
    const constraints = filters.filter((filter) => filter.column === column)
    const positive = constraints.filter((filter) => ['eq', 'in', 'ilike'].includes(filter.operator))
    const match = (filter: LogFilter) =>
      filter.operator === 'ilike' || filter.operator === 'not.ilike'
        ? value.toLowerCase().includes(filter.value.toLowerCase())
        : filter.value.split(',').includes(value)
    if (positive.length && !positive.some(match)) return false
    if (
      constraints.some((filter) => ['neq', 'not.ilike'].includes(filter.operator) && match(filter))
    )
      return false
  }
  return true
}
