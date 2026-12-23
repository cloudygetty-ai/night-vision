// Gallery → Videos → SAVE ALL: one tap per small batch (see saveClips.js).
import { useState, useMemo } from 'react'
import { Btn } from './ui.jsx'
import { planBatches, shareBatch, downloadClips } from './saveClips.js'

export default function SaveAll({ color, clips }) {
  const batches = useMemo(() => planBatches(clips), [clips])
  const [i, setI] = useState(0)             // next batch to share
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState(null)
  const n = clips.length, done = i >= batches.length
  const from = batches.slice(0, i).reduce((a, b) => a + b.length, 0) + 1
  const count = batches[i]?.length || 0
  const to = from + count - 1

  const save = async () => {
    if (busy) return
    if (done) { setI(0); setNote(null); return }
    setBusy(true); setNote(null)
    const r = await shareBatch(batches[i])   // first statement after the tap
    setBusy(false)
    if (r === 'shared') return setI(i + 1)
    if (r === 'cancelled') return
    if (r === 'unsupported') {
      if (navigator.standalone) return setNote('iOS won\'t share videos from the home-screen app here. Open NVS in Safari and try again.')
      await downloadClips(batches[i]); setNote(`Downloads started for ${from}–${to}.`); return setI(i + 1)
    }
    setNote(`Couldn't open the share sheet (${r.name || 'Error'}: ${r.message || 'unknown'}). Tap to try again.`)
  }

  const label = busy ? 'OPENING…'
    : done ? `✓ ALL ${n} SENT — CHECK PHOTOS`
    : batches.length === 1 ? `⤓ SAVE ${n > 1 ? `ALL ${n} VIDEOS` : 'VIDEO'} TO PHONE`
    : `⤓ SAVE ${from}–${to} OF ${n} TO PHONE`

  return (
    <div style={{ display: 'grid', gap: 6, flexShrink: 0 }}>
      <Btn color={color} active={!done && i > 0} onClick={save}>{label}</Btn>
      {!done && <div style={{ fontSize: 12, color: 'rgba(233,241,236,.7)', textAlign: 'center' }}>
        Choose “Save {count > 1 ? `${count} Videos` : 'Video'}” in the share sheet{batches.length > 1 ? ` · batch ${i + 1} of ${batches.length}` : ''}.
      </div>}
      {note && <div role="status" style={{ fontSize: 12, color: '#ffb36b', textAlign: 'center' }}>{note}</div>}
    </div>
  )
}
