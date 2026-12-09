// Prints the loop-guard before/after table (see loop-sim-core.ts). Node >= 22.18 reads the .ts files.
//   node scripts/measure-guard/loop-sim.mjs
import { simulate, table } from './loop-sim-core.ts'

console.log(table(simulate()))
