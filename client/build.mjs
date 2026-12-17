import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { copyFileSync, mkdirSync } from 'node:fs'
const root = dirname(createRequire(import.meta.url).resolve('fs-native-extensions'))
await build({
  entryPoints: {
    skills: 'src/cli/setup/skills.ts',
    cli: 'src/cli/main.ts',
    connector: 'src/connector/main.ts',
  },
  banner: {
    js: "import {createRequire as nativeRequire} from 'node:module'; const loadNative=nativeRequire(import.meta.url),require=loadNative;",
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  plugins: [
    {
      name: 'native',
      setup(b) {
        b.onLoad({ filter: /fs-native-extensions[\\/]binding\.js$/ }, () => ({
          contents:
            "module.exports = loadNative('./native/'+process.platform+'-'+process.arch+'.node')",
        }))
      },
    },
  ],
})
mkdirSync('dist/native', { recursive: true })
copyFileSync(join(root, 'LICENSE'), 'dist/native/LICENSE')
for (const platform of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']) {
  copyFileSync(
    join(root, 'prebuilds', platform, 'fs-native-extensions.node'),
    'dist/native/' + platform + '.node',
  )
}

if (process.platform === 'darwin') {
  execFileSync('/usr/bin/clang', [
    '-arch',
    'arm64',
    '-arch',
    'x86_64',
    '-Wall',
    '-Werror',
    '-O2',
    'src/connector/identity/image.c',
    '-o',
    'dist/native/image',
  ])
}
