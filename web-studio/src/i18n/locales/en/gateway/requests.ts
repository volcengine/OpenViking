const requests = {
  cost: {
    label: 'Estimated cost',
    estimate: 'Est. {{value}}',
    partial: 'Partial',
    partialHint:
      'Some calls have no price or no usage; the estimate includes only the priced usage.',
    includesSummary: 'Includes compression summary calls.',
    unavailable:
      'No estimate: the price or usage is missing, or the call uses a subscription.',
  },
  description:
    'Model requests that went through the gateway and what happened to memory in each. Only metadata is kept: no prompts, replies or memory text.',
  filters: {
    label: 'Show',
    all: 'All',
    messages: 'New messages',
    tools: 'Tool steps',
    issues: 'Issues',
    kind: 'Request type',
    allKinds: 'All types',
    search: 'Search model, conversation or key',
    clear: 'Clear filters',
  },
  scope: 'Filters and search cover the latest {{count}} records.',
  refreshFailed: "Couldn't refresh the list: {{message}}",
  loadFailed: "Couldn't load requests",
  empty: {
    title: 'No requests yet',
    description:
      'Requests show up here once a client sends a model request through the gateway.',
    action: 'Connect a client',
  },
  noMatch: {
    title: 'No matching requests',
    description: 'Try another filter or search term.',
  },
  pagination: {
    summary: '{{total}} records · page {{page}} of {{pageCount}}',
  },
  table: {
    time: 'Time',
    type: 'Type',
    model: 'Model',
    status: 'Status',
    tokens: 'Tokens',
    memory: 'Memory',
    saving: 'Saving',
    issue: 'Issue',
    details: 'Details',
  },
  tokens: {
    input: '{{value}} in',
    cached: '{{value}} cached',
    output: '{{value}} out',
  },
  memory: {
    recalled_one: '{{count}} memory entry added in {{duration}}',
    recalled_other: '{{count}} memory entries added in {{duration}}',
    replayed_one:
      'Memory added to {{count}} earlier message stayed in the history',
    replayed_other:
      'Memory added to {{count}} earlier messages stayed in the history',
    recallFailed: 'Recall failed',
  },
  failover: {
    badge: 'Failed over',
    from: 'Failover from',
    transition: 'From {{name}} ({{reason}})',
    reasons: {
      upstream_unreachable: 'Connection failed',
      upstream_disconnected: 'Connection closed',
    },
  },
  sealing: {
    label: 'Secret sealing',
    badgeSealed: 'Sealed {{value}}',
    badgeEnrolled: 'Stored {{value}}',
    badgeUnsealed: 'Unsealed {{value}}',
    sealed_one: '{{value}} text sealed',
    sealed_other: '{{value}} texts sealed',
    enrolled_one: '{{value}} new value stored',
    enrolled_other: '{{value}} new values stored',
    unsealed_one: '{{value}} reference unsealed',
    unsealed_other: '{{value}} references unsealed',
    nothing: 'On; nothing was sealed in this request',
    calls_one: '{{value}} seal call',
    calls_other: '{{value}} seal calls',
    cacheHits_one: '{{value}} cache hit',
    cacheHits_other: '{{value}} cache hits',
    time: '{{duration}} spent sealing',
    failures: {
      secret_seal_failed: {
        label: 'Seal failed',
        happened:
          'Seal secrets is on, but this request could not be sealed: OpenViking is older than 0.5.7 or unreachable, or a seal call failed, timed out or would store more than 1,024 new values. The gateway refused it with HTTP 503, so nothing unsealed went to the model.',
        streamed:
          'The reply was already streaming when a follow-up model call for OpenViking tools could not be sealed: OpenViking was unreachable, or a seal call failed, timed out or would store more than 1,024 new values. The stream ended with an error event, and the status is still the one the upstream sent. The follow-up call was not sent to the model.',
        action:
          'Upgrade OpenViking or restore the connection to it, or send less content in one request; otherwise turn Seal secrets off in the context profile.',
      },
      secret_seal_invalid_request: {
        label: "Can't seal",
        happened:
          'Seal secrets is on, but this request itself cannot be sealed: a text is too large, the body is compressed or cannot be parsed, or its tool calls could not be unsealed (tools on an endpoint the gateway does not understand, legacy functions, or a Responses request with background: true). The gateway refused it with HTTP 400, so nothing unsealed went to the model.',
        streamed:
          'The reply was already streaming when a follow-up model call for OpenViking tools could not be sealed: a text in it, such as a tool result, is too large. The stream ended with an error event, and the status is still the one the upstream sent. The follow-up call was not sent to the model.',
        action:
          'Send less content in one request, as uncompressed valid JSON, with tools on a supported endpoint and without background; otherwise turn Seal secrets off in the context profile.',
      },
      secret_unseal_failed: {
        label: 'Unseal failed',
        happened:
          "The references in the reply's tool calls could not be resolved, or the reply could not be read, so the client received HTTP 502 instead of the tool calls.",
        streamed:
          'The reply was already streaming when its tool calls could not be unsealed, so it ended with an error event instead of the tool calls; the status is still the one the upstream sent.',
        action:
          'Check that OpenViking is reachable, or turn Seal secrets off in the context profile.',
      },
    },
  },
  details: {
    show: 'Show details',
    hide: 'Hide details',
    time: 'Time',
    requestId: 'Request ID',
    copyRequestId: 'Copy request ID',
    conversation: 'Conversation',
    copyConversation: 'Copy conversation ID',
    anonymous:
      "The client didn't send a conversation ID, so the gateway recognizes this conversation by its history.",
    protocol: 'Protocol',
    upstream: 'Upstream',
    upstreamDeleted: 'Deleted upstream',
    key: 'Gateway key',
    keyRevoked: 'Revoked key',
    duration: 'Duration',
    durationHint: 'From sending the request to the model until the reply ended',
    tokens: 'Tokens',
    tokenLine:
      'Input {{input}} · cached {{cached}} · cache write {{cacheWrite}} · output {{output}}',
    noUsage: "The upstream didn't report token usage",
    firstCall: 'First model call',
    toolCalls_one: 'After OpenViking tools ({{count}} call)',
    toolCalls_other: 'After OpenViking tools ({{count}} calls)',
    cache: 'Prompt cache',
    cacheEligible: 'Long enough to cache (at least {{min}} tokens)',
    cacheIneligible: 'Too short to cache (needs {{min}} tokens)',
    recall: 'Recall',
    recallResult_one: '{{count}} entry in {{duration}}',
    recallResult_other: '{{count}} entries in {{duration}}',
    context: 'Context window',
    contextUsage: 'About {{tokens}} of {{window}} tokens ({{percent}})',
    compactionApplied: 'Sent with the earlier history replaced',
    compactionWritten:
      'Summary of about {{tokens}} tokens written in {{duration}}',
    compactionFailed:
      'Compaction failed ({{reason}}), so the full history was sent',
    compactionBackoff:
      'Compaction skipped after a recent failure, so no new summary was written',
    compactionStillOver:
      'Summary kept, but usage is still at or above Compact at ({{reason}})',
    window: 'Window {{number}}, managed by the model',
    windowReset: 'The model started a new window',
    saving: 'Saving to OpenViking',
    savedMessages_one: '{{count}} message written',
    savedMessages_other: '{{count}} messages written',
    openvikingSession: 'OpenViking session',
    copyOpenvikingSession: 'Copy OpenViking session ID',
    tools: 'OpenViking tools',
    toolsSkipped: 'Not offered: {{reason}}',
    toolRounds:
      'Rounds: {{rounds}} · extra model calls: {{calls}} · tokens added: about {{tokens}}',
    contextOverride: 'Sent in X-OpenViking-Context',
    whatHappened: 'What happened',
    whatToDo: 'What to do',
    httpError:
      'The upstream answered with HTTP {{status}}, and the client received this error.',
    httpErrorAction:
      "Check the upstream's API key, model name and rate limits, or test the upstream.",
  },
  resync: {
    action: 'Resync conversation…',
    hint: 'Starts a new OpenViking session for this conversation; the next finished turn writes the whole history to it. Use it to get a clean copy of the conversation.',
    keyRevoked:
      "The gateway key this conversation used has been revoked, so it can't be resynced.",
    title: 'Start a fresh OpenViking session for this conversation?',
    description:
      'The gateway writes the full history to the new session when the next turn of this conversation ends. What was already saved stays in the old session, so OpenViking may extract some memories twice.',
    confirm: 'Resync',
    done: 'The conversation will be saved again when its next turn ends.',
  },
}

export default requests
