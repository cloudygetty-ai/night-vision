// Run: node tests/save.test.mjs
import { shareFiles, shareBlob, clipName, baseMime } from '../src/engine.js'
import { planBatches, toFiles, shareBatch, downloadClips, MAX_BATCH_BYTES, MAX_BATCH_COUNT } from '../src/saveClips.js'

let pass = 0, fail = 0
const ok = (n, c, d = '') => { c ? (pass++, console.log(`  ✓ ${n}`)) : (fail++, console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`)) }
const group = n => console.log(`\n${n}`)
const setNav = nav => Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true })
const err = (name, message) => Object.assign(new Error(message), { name })
const f = () => [new File(['a'], 'a.mp4', { type: 'video/mp4' })]
const clip = (ts, mb, type = 'video/mp4;codecs=avc1') => ({ ts, size: mb * 1048576, blob: new Blob([new Uint8Array(8)], { type }) })

group('MIME + names (iOS only offers "Save Video" for plain types)')
ok('codecs param stripped', baseMime('video/mp4;codecs=avc1') === 'video/mp4')
ok('empty type defaults to mp4', baseMime('') === 'video/mp4')
ok('mp4-with-codecs clip named .mp4', clipName(clip(1, 1)) === 'nvs-1.mp4')
ok('webm clip named .webm', clipName(clip(2, 1, 'video/webm;codecs=vp9')) === 'nvs-2.webm')

group('Share outcomes')
setNav({ canShare: () => true, share: async () => {} })
ok('completed → shared', (await shareFiles(f())) === 'shared')
setNav({ canShare: () => true, share: async () => { throw err('AbortError', 'Share canceled') } })
ok('user cancel → cancelled', (await shareFiles(f())) === 'cancelled')
setNav({ canShare: () => true, share: async () => { throw err('AbortError', 'Abort due to error while reading files.') } })
const r = await shareFiles(f())
ok('iOS read failure (AbortError) is an error, not a cancel', r instanceof Error && /reading files/.test(r.message))
ok('single-clip ⤴ falls back on that failure', (await shareBlob(new Blob(['a']), 'a.mp4')) === false)
setNav({ canShare: () => true, share: async () => { throw err('NotAllowedError', 'x') } })
ok('NotAllowedError → error', (await shareFiles(f())) instanceof Error)
setNav({ canShare: () => false })
ok('canShare false → unsupported', (await shareFiles(f())) === 'unsupported')
setNav({})
ok('no Web Share → unsupported', (await shareFiles(f())) === 'unsupported')
ok('empty list → unsupported', (await shareFiles([])) === 'unsupported')

group('Batches (iOS loads every shared file into memory — 59 at once crashed it)')
ok('caps: 5 clips / 60MB', MAX_BATCH_COUNT === 5 && MAX_BATCH_BYTES === 60 * 1048576)
const vault59 = Array.from({ length: 59 }, (_, i) => clip(i, 4))
const b59 = planBatches(vault59)
ok('59 small clips → 12 batches of ≤5', b59.length === 12 && b59.every(b => b.length <= 5), b59.map(b => b.length).join())
ok('split by size cap', planBatches([clip(1, 40), clip(2, 40), clip(3, 40)]).length === 3)
ok('oversize clip gets its own batch', planBatches([clip(1, 400), clip(2, 1)]).map(b => b.length).join() === '1,1')
ok('order kept, nothing dropped', b59.flat().map(c => c.ts).join() === vault59.map(c => c.ts).join())

group('Files for a batch')
const files = toFiles([clip(1, 1), { ts: 8, blob: new Blob([], { type: 'video/mp4' }) }])
ok('empty clips skipped', files.length === 1 && files[0].name === 'nvs-1.mp4')
ok('plain MIME on the File', files[0].type === 'video/mp4')
let sharedN = 0
setNav({ canShare: () => true, share: async d => { sharedN = d.files.length } })
ok('shareBatch shares exactly that batch', (await shareBatch(b59[0])) === 'shared' && sharedN === 5)

group('Download fallback')
const clicks = []
globalThis.document = { createElement: () => ({ click() { clicks.push(this.download) } }) }
URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {}
await downloadClips([clip(1, 1), clip(2, 1, 'video/webm')])
ok('one download per clip', clicks.join() === 'nvs-1.mp4,nvs-2.webm')

console.log(`\n${'─'.repeat(50)}\n# ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
