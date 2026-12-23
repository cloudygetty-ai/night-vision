// ═════════════════════════════════════════════════════════════════════════
// SAVE CLIPS — vault videos to the phone (Gallery → Videos → SAVE ALL)
// ═════════════════════════════════════════════════════════════════════════
// iOS loads every shared file into memory before the share sheet opens.
// Sharing a whole vault at once (59 clips in the field) gets the page killed
// ("A problem repeatedly occurred"), so clips go out in small batches, one
// tap each. Files wrap the stored blobs by reference: no copies made here.
import { shareFiles, download, clipName, baseMime } from './engine.js'

export const MAX_BATCH_BYTES = 60 * 1048576
export const MAX_BATCH_COUNT = 5

// Split clips into share-sized batches (a lone clip over the cap gets its own).
export function planBatches(clips, maxBytes = MAX_BATCH_BYTES, maxCount = MAX_BATCH_COUNT) {
  const out = []
  let cur = [], bytes = 0
  for (const c of clips) {
    const sz = c.size || c.blob?.size || 0
    if (cur.length && (bytes + sz > maxBytes || cur.length >= maxCount)) { out.push(cur); cur = []; bytes = 0 }
    cur.push(c); bytes += sz
  }
  if (cur.length) out.push(cur)
  return out
}

export const toFiles = batch => batch
  .filter(c => c.blob?.size)
  .map(c => new File([c.blob], clipName(c), { type: baseMime(c.blob.type) }))

// Must be called straight from a tap: no await before navigator.share.
export const shareBatch = batch => shareFiles(toFiles(batch), 'NVS clips')

// Fallback where file sharing isn't available: one download per clip.
export async function downloadClips(clips) {
  for (const c of clips) {
    const url = URL.createObjectURL(c.blob)
    download(url, clipName(c))
    setTimeout(() => URL.revokeObjectURL(url), 60000)
    await new Promise(r => setTimeout(r, 400))
  }
}
