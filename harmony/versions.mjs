import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex } from '@noble/hashes/utils'

export const revisionKey = (name,size) => JSON.stringify([name,size])

// Keep the UUID-shaped prefix so older AutoBackup clients still show the
// original name. Never treat an unverified legacy filename as proof of a backup.
export function backupName(name,digest) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw '无法确认文件内容，请重新选择。'
  const encoder = new TextEncoder()
  const hex = bytesToHex(sha256(encoder.encode(JSON.stringify([name,digest]))))
  const id = [hex.slice(0,8),hex.slice(8,12),'8'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20,32)].join('-')
  let label='', count=0
  for (const c of name.replace(/[:*?"<>|\x00-\x1f]/g,'_')) {
    count += encoder.encode(c).length
    if (count>180) break
    label+=c
  }
  return 'autobackup-file-'+id+'-'+(label.replace(/^[. ]+|[. ]+$/g,'') || 'file')
}
