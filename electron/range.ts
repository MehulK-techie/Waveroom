/** Parses a single HTTP Range header. Null: send the whole file. 'invalid': answer 416. */
export function parseRange(header: string | null, size: number): { start: number; end: number } | 'invalid' | null {
  if (!header) return size > 0 ? null : 'invalid';
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return 'invalid';
  let start: number;
  let end = size - 1;
  if (!m[1]) start = Math.max(0, size - Number(m[2])); // last N bytes
  else { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
  return start > end || start >= size ? 'invalid' : { start, end };
}
