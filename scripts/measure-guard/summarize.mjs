// Summarize results/*.jsonl: node scripts/measure-guard/summarize.mjs [files...]  (default: all in results/)
// One row per file's variant. "agree" is agreement with the case labels in cases.ts (the author's reading of the
// guard prompt, not ground truth); the numbers are exactly what the records hold.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarize, table } from './summarize-core.ts'

const load = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
const dir = join(dirname(fileURLToPath(import.meta.url)), 'results')
const files = process.argv.length > 2 ? process.argv.slice(2) : readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort().map(f => join(dir, f))
console.log(table(files.map(f => summarize(load(f)))))
