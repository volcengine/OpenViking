import assert from 'node:assert/strict'
import test from 'node:test'
import {
  checkReference,
  findRoute,
  inlineHttpReferences,
  localCurlReferences,
  normalizePath,
} from './api-route-matching.mjs'

const table = new Map([
  ['POST /api/v1/sessions/{}/commit', { pathParameters: new Set(['session_id']) }],
  ['GET /api/v1/sessions/{}/context', { pathParameters: new Set(['session_id']) }],
  ['DELETE /api/v1/skills/{}', { pathParameters: new Set(['skill_name']) }],
  ['GET /api/v1/skills', { pathParameters: new Set() }],
  ['GET /health', { pathParameters: new Set() }],
])

test('normalizePath folds a typed placeholder and a trailing slash', () => {
  assert.equal(normalizePath('/api/v1/x/{id}/'), '/api/v1/x/{}')
  assert.equal(normalizePath('/api/v1/x/{id:str}'), '/api/v1/x/{}')
  assert.equal(normalizePath('/api/v1/x?query=1'), '/api/v1/x')
  assert.equal(normalizePath('/'), '/')
})

test('findRoute matches an exact path and a placeholder path', () => {
  assert.ok(findRoute('GET', '/api/v1/skills', table))
  assert.ok(findRoute('GET', '/api/v1/sessions/abc/context', table))
  assert.equal(findRoute('POST', '/api/v1/skills', table), undefined)
})

test('a stale placeholder name is reported with the route it belongs to', () => {
  const problem = checkReference('POST', '/api/v1/sessions/{id}/commit', table)
  assert.match(problem, /unknown path parameter id/)
  assert.match(problem, /the route names session_id/)
})

test('a correct placeholder name and a concrete value both pass', () => {
  assert.equal(checkReference('POST', '/api/v1/sessions/{session_id}/commit', table), undefined)
  assert.equal(checkReference('POST', '/api/v1/sessions/abc/commit', table), undefined)
  assert.equal(checkReference('DELETE', '/api/v1/skills/{skill_name}', table), undefined)
})

test('an unknown route is reported, and a wrong method is not silently accepted', () => {
  assert.match(checkReference('GET', '/api/v1/search/find', table), /unknown HTTP route/)
  assert.match(checkReference('GET', '/api/v1/sessions/{}/commit', table), /unknown HTTP route/)
})

test('inlineHttpReferences picks up prose and table mentions only', () => {
  const references = inlineHttpReferences(
    'Call `POST /api/v1/sessions/{session_id}/commit` and then GET /health.\n' +
    'The /api/v1/thing path without a method is not a reference.'
  )
  assert.deepEqual(references, [
    ['POST', '/api/v1/sessions/{session_id}/commit'],
    ['GET', '/health'],
  ])
})

test('localCurlReferences reads a fenced curl and infers POST from a body', () => {
  const references = localCurlReferences(
    '```bash\ncurl http://localhost:1933/api/v1/search/find \\\n' +
    '  -H "X-API-Key: k" \\\n  -d \'{"query": "x"}\'\n```\n'
  )
  assert.deepEqual(references, [['POST', '/api/v1/search/find']])
})

test('localCurlReferences honours -X and ignores a URL inside the body', () => {
  const references = localCurlReferences(
    '```bash\ncurl -X GET http://127.0.0.1:1933/health\n' +
    'curl http://127.0.0.1:9999/cb -d \'{"redirect_uris":["http://127.0.0.1:9999/cb"]}\'\n```\n'
  )
  assert.deepEqual(references, [
    ['GET', '/health'],
    ['POST', '/cb'],
  ])
})

test('localCurlReferences skips a remote origin and prose that mentions curl', () => {
  assert.deepEqual(
    localCurlReferences('```bash\ncurl https://openviking.ai/api/v1/x\n```\n'),
    []
  )
  assert.deepEqual(
    localCurlReferences('You can curl http://localhost:1933/api/v1/x if you like.\n'),
    []
  )
})
