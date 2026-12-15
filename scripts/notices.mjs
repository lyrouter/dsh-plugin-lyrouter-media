import { readFile, writeFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// Count packages whose JS or CSS actually contributes to the distributed bundles.
export async function writeNotices(root, builds) {
  const notices = new Map()
  const modules = new Set(builds.flatMap(build => Object.values(build.metafile.outputs)
    .flatMap(output => Object.entries(output.inputs).filter(([, info]) => info.bytesInOutput > 0)
      .map(([file]) => file))))
  for (const file of modules) {
    const path = resolve(root, file).replaceAll('\\', '/')
    const marker = '/node_modules/'
    if (!path.includes(marker)) continue
    const start = path.lastIndexOf(marker) + marker.length
    const parts = path.slice(start).split('/')
    const folder = path.slice(0, start) + parts.slice(0, parts[0].startsWith('@') ? 2 : 1).join('/')
    if (notices.has(folder)) continue
    const pkg = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'))
    const names = (await readdir(folder)).filter(n => /^(licen[cs]e|copying|notice)(\..*)?$/i.test(n)).sort()
    if (!names.length) throw new Error('Missing license for ' + pkg.name)
    const texts = await Promise.all(names.map(n => readFile(join(folder, n), 'utf8')))
    const url = pkg.homepage || 'https://www.npmjs.com/package/' + pkg.name
    notices.set(folder, '## ' + pkg.name + ' ' + pkg.version + ' (' + pkg.license + ')\n\n' +
      url + '\n\n```text\n' + texts.map(s => s.trim().replaceAll('\r\n', '\n')).join('\n\n') + '\n```')
  }
  if (!notices.size) throw new Error('No bundled dependencies found')
  const entries = [...new Set(notices.values())].sort()
  await writeFile(join(root, 'THIRD_PARTY_NOTICES.md'),
    '# Third-party notices\n\nLYRouter Studio includes code from the following projects.\n\n' +
    entries.join('\n\n') + '\n')
}
