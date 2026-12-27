export function requireReportWrite(result) {
  if (result.changes !== 1) throw new Error('Report write did not affect one row')
}
