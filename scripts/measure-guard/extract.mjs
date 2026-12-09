// Pull the guard_probe records out of a `claude -p --output-format stream-json` transcript.
import { readFileSync } from 'node:fs'
const marker = 'PROBE_RECORDS '
for (const line of readFileSync(process.argv[2], 'utf8').split('\n')) {
  if (!line.includes(marker)) continue
  let event
  try { event = JSON.parse(line) } catch { continue }
  const blocks = event?.message?.content
  if (!Array.isArray(blocks)) continue
  for (const block of blocks) {
    if (block?.type !== 'tool_result') continue
    const text = typeof block.content === 'string' ? block.content : (block.content ?? []).map(b => b.text ?? '').join('')
    const at = text.indexOf(marker)
    if (at < 0) continue
    for (const record of JSON.parse(text.slice(at + marker.length))) console.log(JSON.stringify(record))
  }
}
