// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { hostPlatformId } from '../../daemon/src/platform/index.mjs';
import { upgradeArtifactId } from '../../daemon/src/capabilities.mjs';

import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// What an OpenViking SuperAgent release is made of and where it is downloaded from, shared by
// the build and publish scripts and the console.

// The platforms an OpenViking SuperAgent release ships for, and how Node.js and lark-cli name them.
// Source-only targets may download dependencies but cannot build releases.
// musl (Alpine) remains unsupported.

export const PLATFORMS = Object.freeze(createRequire(import.meta.url)('../artifact-platforms.json'));

export function hostPlatform(id = hostPlatformId) {
  if (!PLATFORMS[id]) throw new Error(`no OpenViking SuperAgent build for ${id}`);
  return id;
}

export function platform(id) {
  const value = PLATFORMS[id];
  if (!value) throw new Error(`unknown platform ${id}; one of ${Object.keys(PLATFORMS).join(', ')}`);
  return value;
}

export function artifactName(version, id) {
  return `superagent-${version}-${id}.tar.gz`;
}

// How a published build reaches a machine. `release` downloads the tar.gz the
// console publishes itself; `installer` hands the platform's own installer the
// job, because a Windows release is a ZIP that only that installer can verify,
// unpack and switch the release links for (see windows-installer.mjs).
export function upgradeMode(id = hostPlatformId) {
  const mode = PLATFORMS[upgradeArtifactId(id)]?.upgrade;
  if (mode !== 'release' && mode !== 'installer') {
    throw new Error(`no automatic upgrade path for ${id}`);
  }
  return mode;
}

// Every downloaded file is checked against a SHA-256 that came from elsewhere.

export async function download(url, target, { fetchImpl = globalThis.fetch, headers = {} } = {}) {
  const response = await fetchImpl(url, { headers, redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`download failed (HTTP ${response.status}): ${url}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.part`;
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temporary));
  fs.renameSync(temporary, target);
  return target;
}

export async function fetchText(url, { fetchImpl = globalThis.fetch, headers = {} } = {}) {
  const response = await fetchImpl(url, { headers, redirect: 'follow' });
  if (!response.ok) throw new Error(`request failed (HTTP ${response.status}): ${url}`);
  return response.text();
}

export function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function assertSha256(filePath, expected) {
  const actual = sha256File(filePath);
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${path.basename(filePath)}: expected ${expected}, got ${actual}`);
  }
}

// The entry for one file in a `sha256  name` listing (SHASUMS256.txt, checksums.txt).
export function checksumFor(listing, name) {
  for (const line of String(listing).split('\n')) {
    const [hash, file] = line.trim().split(/\s+/);
    if (file === name && /^[0-9a-f]{64}$/.test(hash)) return hash;
  }
  throw new Error(`no checksum listed for ${name}`);
}

// Every release is published to two places with their own layouts:
//   tos     <base>/latest, <base>/releases/<version>/<file>
//   github  <base>/openviking-superagent-latest/latest,
//           <base>/openviking-superagent@<version>/<file>
export const GITHUB_DOWNLOAD_BASE = 'https://github.com/volcengine/OpenViking/releases/download';
export const SOURCE_KINDS = Object.freeze(['tos', 'github']);

function source(kind, base) {
  const trimmed = String(base || '').replace(/\/+$/, '');
  return SOURCE_KINDS.includes(kind) && /^https?:\/\//.test(trimmed) ? { kind, base: trimmed } : null;
}

// The sources a release build records in its release.json: `downloadBase`
// (still read by releases from before `sources`) first, then GitHub Releases.
// An empty githubBase leaves GitHub out.
export function releaseSources(downloadBase, githubBase = GITHUB_DOWNLOAD_BASE) {
  return [source('tos', downloadBase), source('github', githubBase)].filter(Boolean);
}

// Where releases are downloaded from, in the order they are tried:
// OV_SUPERAGENT_DOWNLOAD_BASE alone when it is set (as for the installers),
// else the installed release's `sources`, else its `downloadBase` (a release
// from before `sources`). OV_SUPERAGENT_GITHUB_BASE replaces the GitHub source,
// or adds it next to OV_SUPERAGENT_DOWNLOAD_BASE; empty, it removes it.
export function downloadSources(env = process.env, releaseMetadata = null) {
  let sources;
  if (env.OV_SUPERAGENT_DOWNLOAD_BASE) sources = [source('tos', env.OV_SUPERAGENT_DOWNLOAD_BASE)];
  else if (Array.isArray(releaseMetadata?.sources)) sources = releaseMetadata.sources.map(entry => source(entry?.kind, entry?.base));
  else sources = [];
  sources = sources.filter(Boolean);
  if (!sources.length && !env.OV_SUPERAGENT_DOWNLOAD_BASE) sources = [source('tos', releaseMetadata?.downloadBase)].filter(Boolean);
  if (env.OV_SUPERAGENT_GITHUB_BASE !== undefined) {
    sources = sources.filter(entry => entry.kind !== 'github');
    const github = source('github', env.OV_SUPERAGENT_GITHUB_BASE);
    if (github) sources.push(github);
  }
  sources = sources.filter((entry, index) => sources.findIndex(other => other.kind === entry.kind && other.base === entry.base) === index);
  if (!sources.length) throw new Error('no release download base: set OV_SUPERAGENT_DOWNLOAD_BASE');
  return sources;
}

// Where releases are published: OV_SUPERAGENT_DOWNLOAD_BASE, else the base the
// installed release was built for (its release.json). The first source's base.
export function downloadBase(env = process.env, releaseMetadata = null) {
  return downloadSources(env, releaseMetadata)[0].base;
}

// URLs on one source: a source from downloadSources, or a bare base in the
// TOS layout.
const asSource = from => (typeof from === 'string' ? { kind: 'tos', base: from } : from);

export function latestUrl(from) {
  const { kind, base } = asSource(from);
  return kind === 'github' ? `${base}/openviking-superagent-latest/latest` : `${base}/latest`;
}

export function releaseUrls(from, version, platformId) {
  const { kind, base } = asSource(from);
  const directory = kind === 'github'
    ? `${base}/openviking-superagent@${encodeURIComponent(version)}`
    : `${base}/releases/${encodeURIComponent(version)}`;
  return {
    latest: latestUrl(from),
    manifest: `${directory}/release.json`,
    artifact: `${directory}/${artifactName(version, platformId)}`,
  };
}

export function assertVersion(version) {
  if (typeof version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(version)) {
    throw new Error(`release version is not path-safe: ${JSON.stringify(version)}`);
  }
  return version;
}
