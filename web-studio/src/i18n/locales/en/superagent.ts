const superagent = {
  title: 'OVSA control',
  subtitle:
    'Status and settings of the OpenViking SuperAgent daemon on this machine.',
  connection: {
    address: 'Daemon address',
    addressHint:
      'The admin API listens on this machine only (127.0.0.1, port 3738 by default).',
    token: 'Admin token',
    tokenHint:
      'Only needed when the daemon runs with OV_SUPERAGENT_ADMIN_TOKEN. It stays in this browser.',
    connect: 'Connect',
    connecting: 'Connecting…',
    disconnect: 'Disconnect',
  },
  state: {
    connected: 'Connected',
    unreachable: 'Cannot reach the daemon',
    unauthorized: 'The daemon rejected this token',
    stale: 'Settings changed elsewhere; reloaded',
    notConnected: 'Not connected',
  },
  daemon: {
    title: 'Daemon',
    version: 'Version',
    instance: 'Instance',
    uptime: 'Uptime',
    status: 'Status',
    subscriber: 'Subscriber',
    connectors: 'Connectors',
    running: 'running',
    stopped: 'stopped',
    degraded: 'degraded',
  },
  router: {
    title: 'Router',
    runtime: 'Runtime',
    model: 'Model',
    resolvedModel: 'Resolved model',
    effort: 'Effort',
    queued: 'Queued inputs',
    session: 'Session',
    phase: 'Phase',
    connected: 'connected',
    disconnected: 'disconnected',
  },
  workers: {
    title: 'Workers',
    runtime: 'Runtime',
    followRouter: 'Follow router',
    model: 'Model',
    effort: 'Effort',
    slots: 'Slots',
    reserved: 'Follow-up reserved',
    inUse: 'In use',
    cliDefault: 'CLI default',
    none: 'This instance has no worker scheduler.',
  },
  tasks: {
    title: 'Tasks',
    total: 'Total',
    live: 'Running now',
    recent: 'Recently ended',
    none: 'No tasks',
    round: 'Round {{round}}',
    turns: '{{count}} turns',
    report: 'Report {{state}}',
  },
  settings: {
    title: 'Settings',
    description:
      'The same settings as the /runtime card in the agent chat, applied through the same commands.',
    routerSection: 'Router',
    workerSection: 'Workers',
    runtime: 'Runtime',
    model: 'Model',
    modelHint: 'Leave empty to keep what is set.',
    effort: 'Effort',
    slots: 'Worker slots',
    reservedSlots: 'Reserved for follow-ups',
    apply: 'Apply',
    applying: 'Applying…',
    applied: 'Applied',
    noChange: 'Nothing to change',
    partial: 'Some changes were not applied',
    staleReload:
      'Settings changed since this page loaded. Review and apply again.',
    effectNote:
      'Runtime and model changes apply to the next turn; worker changes apply to new tasks, and tasks already running stay where they are.',
    restartNote: 'No restart is needed for anything on this page.',
    availability: 'not installed here',
    scopeHint:
      'Worker model and effort are kept per runtime; empty means the CLI default or, on the router runtime, the router’s value.',
  },
  audit: {
    title: 'Change log',
    empty: 'No changes recorded yet.',
    ok: 'applied',
    failed: 'failed',
  },
  units: {
    days: '{{count}}d',
    hours: '{{count}}h',
    minutes: '{{count}}m',
    seconds: '{{count}}s',
  },
  errors: {
    unreachable:
      'No answer from {{address}}. Check that OpenViking SuperAgent is running and the address is right.',
    unauthorized:
      'The daemon requires an admin token. Enter the value of OV_SUPERAGENT_ADMIN_TOKEN.',
    generic: 'The daemon answered with an error: {{message}}',
  },
} as const

export default superagent
