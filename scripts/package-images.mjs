import { image, resolveImages, services } from '../client/src/cli/setup/images.ts'
import { readFileSync, writeFileSync } from 'node:fs'
const pins = await resolveImages()
let compose = readFileSync('client/compose.yaml', 'utf8')
for (const service of services) {
  const dev = service === 'app' ? 'myrmivo-dev' : 'myrmivo-web-dev'
  const line = '    image: ' + dev + ':local'
  if (!compose.includes(line + '\n')) throw Error('Unexpected development image for ' + service)
  compose = compose.replace(line + '\n', '    image: ' + image(service, pins[service]) + '\n')
}
writeFileSync(process.argv[2], compose)
