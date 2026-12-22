import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FALLBACK_VERSION,
  makeFallbackDownloads,
  parseTronDesktopManifest,
  resolveLatestDesktopDownloads,
} from './desktop-downloads.ts'

function buildTronPayload(options: { version?: string; omitLinuxArm64?: boolean } = {}) {
  const version = options.version ?? '1.0.48'
  const linuxDownloadUrls: Record<string, string> = {
    x64: `https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/620000001/${version}/linux-x64/OpenViking-${version}-linux-x86_64.AppImage`,
  }
  const linuxCnDownloadUrls: Record<string, string> = {
    x64: `https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/620000001/${version}/linux-x64/OpenViking-${version}-linux-x86_64.AppImage`,
  }
  if (!options.omitLinuxArm64) {
    linuxDownloadUrls.arm64 = `https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/620000001/${version}/linux-arm64/OpenViking-${version}-linux-arm64.AppImage`
    linuxCnDownloadUrls.arm64 = `https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/620000001/${version}/linux-arm64/OpenViking-${version}-linux-arm64.AppImage`
  }

  return {
    err_code: 0,
    data: {
      manifest: {
        darwin: {
          version,
          urls: [
            {
              region: 'sg',
              download_urls: {
                arm64: `https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/620000001/${version}/darwin-arm64/OpenViking-${version}-mac-arm64.dmg`,
                x64: `https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/620000001/${version}/darwin-x64/OpenViking-${version}-mac-x64.dmg`,
              },
            },
            {
              region: 'cn',
              download_urls: {
                arm64: `https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/620000001/${version}/darwin-arm64/OpenViking-${version}-mac-arm64.dmg`,
                x64: `https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/620000001/${version}/darwin-x64/OpenViking-${version}-mac-x64.dmg`,
              },
            },
          ],
        },
        win32: {
          version,
          urls: [
            {
              region: 'sg',
              download_urls: {
                x64: `https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/620000001/${version}/win32-x64/OpenViking-${version}-win-x64.exe`,
              },
            },
            {
              region: 'cn',
              download_urls: {
                x64: `https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/620000001/${version}/win32-x64/OpenViking-${version}-win-x64.exe`,
              },
            },
          ],
        },
        linux: {
          version,
          urls: [
            { region: 'sg', download_urls: linuxDownloadUrls },
            { region: 'cn', download_urls: linuxCnDownloadUrls },
          ],
        },
      },
    },
  }
}

test('parses a complete Tron manifest for both sg and cn regions with all six links', () => {
  const sg = parseTronDesktopManifest(buildTronPayload({ version: '1.0.48' }), 'sg')
  assert.ok(sg)
  assert.equal(sg.version, '1.0.48')
  assert.match(sg.macArm64, /tron-demo-sg.*mac-arm64\.dmg$/)
  assert.match(sg.macX64, /tron-demo-sg.*mac-x64\.dmg$/)
  assert.match(sg.winX64, /tron-demo-sg.*win-x64\.exe$/)
  assert.match(sg.linuxX64AppImage, /tron-demo-sg.*linux-x86_64\.AppImage$/)
  assert.match(sg.linuxX64Deb, /tron-demo-sg.*linux-amd64\.deb$/)
  assert.match(sg.linuxArm64AppImage, /tron-demo-sg.*linux-arm64\.AppImage$/)

  const cn = parseTronDesktopManifest(buildTronPayload({ version: '1.0.48' }), 'cn')
  assert.ok(cn)
  assert.match(cn.linuxArm64AppImage, /bytegoofy\.com.*linux-arm64\.AppImage$/)
})

test('rejects partial manifests missing linux arm64 so fallback links survive', async () => {
  const partial = buildTronPayload({ version: '1.0.48', omitLinuxArm64: true })
  assert.equal(parseTronDesktopManifest(partial, 'sg'), null)
  assert.equal(parseTronDesktopManifest(partial, 'cn'), null)

  const seenUrls: string[] = []
  const resolved = await resolveLatestDesktopDownloads({
    preferCn: false,
    fetchImpl: (async (input: string | URL | Request) => {
      seenUrls.push(String(input))
      return new Response(JSON.stringify(partial), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof globalThis.fetch,
  })

  // Continues across all candidate sources and falls back cleanly with all 6 links intact.
  assert.equal(seenUrls.length, 4)
  assert.deepEqual(resolved, makeFallbackDownloads(false))
  assert.equal(resolved.version, FALLBACK_VERSION)
  assert.ok(resolved.macArm64)
  assert.ok(resolved.macX64)
  assert.ok(resolved.winX64)
  assert.ok(resolved.linuxX64AppImage)
  assert.ok(resolved.linuxX64Deb)
  assert.ok(resolved.linuxArm64AppImage)
})

test('continues to the next branch when the first branch returns a partial manifest', async () => {
  const partialMaster = buildTronPayload({ version: '1.0.49', omitLinuxArm64: true })
  const completeFallbackBranch = buildTronPayload({ version: '1.0.48', omitLinuxArm64: false })

  const resolved = await resolveLatestDesktopDownloads({
    preferCn: true,
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input)
      const body = url.includes('branch=master') ? partialMaster : completeFallbackBranch
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof globalThis.fetch,
  })

  assert.equal(resolved.version, '1.0.48')
  assert.match(resolved.linuxArm64AppImage, /bytegoofy\.com.*1\.0\.48.*linux-arm64\.AppImage$/)
})
