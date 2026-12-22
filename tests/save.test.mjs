// Run: node tests/save.test.mjs
import { shareFiles, saveClips, clipName } from '../src/engine.js'

let pass = 0, fail = 0
const ok = (n, c, d = '') => { c ? (pass++, console.log(`  ✓ ${n}`)) : (fail++, console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`)) }
const group = n => console.log(`\n${n}`)

const setNav = nav => Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true })
const clips = [
  { ts: 1, blob: new Blob(['a'], { type: 'video/mp4' }) },
  { ts: 2, blob: new Blob(['b'], { type: 'video/webm' }) },
]
const clicks = []
globalThis.document = { createElement: () => ({ click() { clicks.push(this.download) } }) }
URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {}

group('clipName')
ok('mp4 clip gets .mp4', clipName(clips[0]) === 'nvs-1.mp4')
ok('webm clip gets .webm', clipName(clips[1]) === 'nvs-2.webm')

group('Share sheet available (iOS: "Save N Videos")')
{
  let shared = null
  setNav({ canShare: () => true, share: async d => { shared = d } })
  const how = await saveClips(clips)
  ok('every clip goes into one share call', shared?.files?.length === 2)
  ok('files keep their names', shared?.files?.map(f => f.name).join() === 'nvs-1.mp4,nvs-2.webm')
  ok('reports shared, no downloads', how === 'shared' && clicks.length === 0)
}

group('User cancels the share sheet')
{
  setNav({ canShare: () => true, share: async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }) } })
  ok('cancel counts as handled — no surprise download', (await shareFiles([new File(['a'], 'a.mp4')])) === true)
  setNav({ canShare: () => true, share: async () => { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }) } })
  ok('a real share failure falls back', (await shareFiles([new File(['a'], 'a.mp4')])) === false)
}

group('No file sharing (desktop / some Android browsers)')
{
  setNav({})
  clicks.length = 0
  const how = await saveClips(clips)
  ok('downloads every clip', how === 'downloaded' && clicks.length === 2)
  ok('download names match clips', clicks.join() === 'nvs-1.mp4,nvs-2.webm')
  ok('empty list shares nothing', (await shareFiles([])) === false)
}

console.log(`\n${'─'.repeat(50)}\n# ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
