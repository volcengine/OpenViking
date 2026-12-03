// Route matching shared by `check-api-reference.mjs` and its tests.
//
// The API pages are checked against every mounted route; the rest of the site
// names routes in passing, often next to URLs of other services, so those pages
// are only checked for local references (an inline `METHOD /path`, or a curl
// whose origin is this machine).

export const httpMethods = 'GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|PROPFIND|MKCOL|MOVE'

export const curlUrlPattern =
  String.raw`["']?https?:\/\/[^/\s"']+(\/[A-Za-z0-9_{}<>?=&./:%+-]+)`

export const localCurlOrigins = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]'])

export function normalizePath(value) {
  const pathname = value.split('?')[0].replace(/\/$/, '') || '/'
  return pathname.replace(/\{[^}:]+(?::[^}]+)?\}/g, '{}')
}

export function findRoute(method, documentedPath, table) {
  const normalizedPath = normalizePath(documentedPath)
  const exact = table.get(`${method} ${normalizedPath}`)
  if (exact) return exact
  for (const [candidate, candidateContract] of table) {
    const separator = candidate.indexOf(' ')
    const candidateMethod = candidate.slice(0, separator)
    const candidatePath = candidate.slice(separator + 1)
    if (candidateMethod !== method) continue
    const placeholderPattern = candidatePath.startsWith('/webdav/resources/{}')
      ? '.+'
      : '[^/]+'
    const pattern = candidatePath
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\\\{\\\}/g, placeholderPattern)
    if (new RegExp(`^${pattern}$`).test(normalizedPath)) return candidateContract
  }
  return undefined
}

// An inline `METHOD /api/...` mention, the form prose and tables use. A sentence
// period or comma after the path is punctuation, not part of the route.
export function inlineHttpReferences(source) {
  return Array.from(
    source.matchAll(
      new RegExp(
        `\\b(${httpMethods})\\s+((?:\\/api\\/|\\/webdav\\/|\\/bot\\/|\\/(?:health|ready|metrics)\\b)` +
        `[A-Za-z0-9_{}?=&./:-]*)`,
        'g'
      )
    ),
    (match) => [match[1], match[2].replace(/[.,;:]+$/, '')]
  )
}

// A curl command whose request target is on this machine. Only fenced examples
// are commands; prose that mentions curl is not.
export function localCurlReferences(source) {
  const references = []
  for (const block of source.matchAll(/```(?:bash|sh|shell|console)\n([\s\S]*?)\n```/g)) {
    // A command continues on the indented lines that carry its flags, including
    // the `-d` line that makes it a POST.
    for (const match of block[1].matchAll(
      /\bcurl\b[^\n]*(?:\r?\n[ \t]{2,}-[^\n]*)*/g
    )) {
      const command = match[0]
      // A body turns a curl into a POST unless the command says otherwise, and a
      // URL inside the body is payload, not the request target.
      const bodyPattern =
        /(?:^|\s)(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form)\s+(?:'[^']*'|"[^"]*"|\S+)/
      const hasBody = bodyPattern.test(command)
      const target = command.replace(new RegExp(bodyPattern.source, 'g'), ' ')
      const url = target.match(new RegExp(curlUrlPattern))
      if (!url) continue
      const origin = target.match(/https?:\/\/([^/\s"']+)/)?.[1] ?? ''
      if (!localCurlOrigins.has(origin.split(':')[0])) continue
      const explicitMethod = command.match(
        new RegExp(`(?:-X|--request)\\s+(${httpMethods})\\b`)
      )?.[1]
      references.push([explicitMethod ?? (hasBody ? 'POST' : 'GET'), url[1]])
    }
  }
  return references
}

// Resolve one documented reference against a route table. A concrete value is a
// legal stand-in for a placeholder, so a path segment that a mounted route names
// as `{}` still resolves; the contract is then compared with the placeholder
// names the page actually wrote, which is how a stale name like `{id}` is caught
// instead of being normalized away.
export function checkReference(method, documentedPath, table) {
  const contract =
    findRoute(method, documentedPath, table) ??
    findRoute(method, documentedPath.replace(/\/[^/{}]+/g, '/{}'), table)
  if (!contract) {
    return `unknown HTTP route ${method} ${normalizePath(documentedPath)}`
  }
  const documented = new Set(
    Array.from(documentedPath.split('?')[0].matchAll(/\{([^}]+)\}/g), (item) => item[1])
  )
  const unknown = [...documented].filter((name) => !contract.pathParameters.has(name))
  if (!unknown.length) return undefined
  const expected = [...contract.pathParameters].join(', ') || 'none'
  return (
    `${method} ${normalizePath(documentedPath)} has unknown path parameter ` +
    `${unknown.join(', ')}; the route names ${expected}`
  )
}
