import { createServer } from 'node:net'

export async function checkMcpPort(port = Number(process.env.MYRMIVO_TEST_MCP_PORT || 17892)) {
  const probe = createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', () =>
      reject(
        Error(
          'MCP port ' +
            port +
            ' is unavailable. Stop the other Myrmivo installation before starting this one.',
        ),
      ),
    )
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()))
  })
}
