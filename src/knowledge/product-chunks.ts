/** Preserve the exact local splitter and expose its source offsets, including trimmed whitespace. */
export function localChunkRanges(body: string): { start: number; end: number }[] {
  let base = 0;
  const ranges = [];
  const sections = body.split(/(?=^#{1,6}\s+)/m);
  for (const raw of sections) {
    const start = base + raw.length - raw.trimStart().length;
    const end = start + raw.trim().length;
    for (let pos = start; pos < end; pos += 2_000) ranges.push({ start: pos, end: Math.min(pos + 2_000, end) });
    base += raw.length;
  }
  if (!ranges.length) {
    for (let start = 0; start < body.length; start += 2_000) ranges.push({ start, end: Math.min(start + 2_000, body.length) });
  }
  return ranges.length ? ranges : [{ start: 0, end: 0 }];
}
