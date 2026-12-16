import { openSync, closeSync, readSync, fstatSync, constants } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

// Inspect only newly appended events of the addressed test session.
// Enqueue alone does not establish that the client consumed the message.
export function receipt(path: string, session: string, marker: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  const initial = fstatSync(fd)
  let offset = initial.size
  return {
    close: () => closeSync(fd),
    async received() {
      let tail = Buffer.alloc(0)
      for (let tick = 0; tick < 40; tick++) {
        const size = fstatSync(fd).size
        if (size < offset || size - initial.size > 2 * 1024 * 1024) return false
        if (size > offset) {
          const buf = Buffer.alloc(size - offset)
          const count = readSync(fd, buf, 0, buf.length, offset)
          offset += count
          tail = Buffer.concat([tail, buf.subarray(0, count)])
          for (let end = tail.indexOf(10); end !== -1; end = tail.indexOf(10)) {
            const line = tail.subarray(0, end)
            tail = tail.subarray(end + 1)
            if (!line.includes(marker)) continue
            const event = JSON.parse(line.toString())
            if (
              event.sessionId === session &&
              event.type === 'user' &&
              event.message?.role === 'user' &&
              typeof event.message.content === 'string' &&
              event.message.content.includes(marker)
            )
              return true
          }
        }
        await delay(100)
      }
      return false
    },
  }
}
