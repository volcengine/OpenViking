const workspace = {
  appShell: {
    adminNavigation: {
      gateway: 'Gateway',
      loadingUsers: 'Loading users…',
      userScopeUnavailable:
        'The selected User identity is unavailable. Check its API Key or select another User.',
      userFilter: 'Filter by User',
      allUsers: 'All users in this space',
      currentTaskUser: 'Current management identity',
      userKeyUnavailable: 'No usable User API Key is available',

      spaces: 'Data spaces',
      generalConfiguration: 'General configuration',
      modelConfiguration: 'Model configuration',
      accountAdminUnavailable:
        'No usable Admin API Key was found for this space. Check the administrator credentials in User & API Keys.',
      accountAdminLookupFailed:
        'Unable to retrieve or verify the Admin API Key for this space. Check the connection and try again.',
      scopeUnavailable:
        'The current management credential cannot query this space.',
      spaceScope: 'This page shows data for this space only.',
      overview: 'Overview',
      currentSpace: 'Current space: {{space}}',
      dashboard: 'Dashboard',
      members: 'Spaces and members',
      users: 'User & API Keys',
      spaceConfiguration: 'Space configuration',
      permissions: 'Directory permissions',
      extraction: 'Memory extraction rules',
      services: 'Service configuration',
      operations: 'Operations',
      monitoring: 'Monitoring',
      tasks: 'Task monitoring',
      extensions: 'Extensions',
    },
    userManagement: {
      userId: 'User ID',
      apiKeys: 'API Keys',
      help: 'Manage members, API keys, and memory policies in this data space.',
      keyNotice:
        'API keys provide long-term access to OpenViking. Keep them private to prevent unauthorized access, security risks, or unexpected charges.',
      agentNotice:
        'An Agent configured with a member’s API key can access everything that member can see. Manage external sharing and cross-border access carefully.',
      search: 'Search...',
      addMember: 'Add member',
      members: 'Members · {{total}}',
      groups: 'Groups · {{total}}',
      userActions: 'Actions for {{user}}',
      makeAdmin: 'Make administrator',
      makeMember: 'Make member',
    },
    spaces: {
      createDescription:
        'Create a data space with its initial administrator, then switch to it.',
      title: 'Data spaces',
      description: 'Manage data spaces and their members.',
      count: '{{count}} spaces',
      search: 'Search...',
      create: 'Create space',
      name: 'Space name',
      members: 'Members',
      createdAt: 'Created at',
      actions: 'Actions',
      memberCount: '{{count}} members',
      empty: 'No data spaces yet',
      noResults: 'No matching data spaces',
      unavailable: 'Only Root administrators can manage data spaces.',
      loading: 'Loading data spaces…',
      retry: 'Retry',
    },
    apiKey: {
      title: 'API Key',
      userId: 'User ID',
      account: 'Account',
      credentialType: 'Credential type',
      root: 'Root API Key',
      trusted: 'Trusted credential (Root API Key)',
      management: 'Management API Key',
      unset: 'Not selected',
      empty: 'No API Key configured for this identity',
      show: 'Show API Key',
      hide: 'Hide API Key',
      copy: 'Copy API Key',
      copied: 'Copied',
    },
    studioSettings: {
      switchAccount: 'Switch account',
      apiKeySignIn: 'Signed in with API Key',
      connections: 'Saved connections',
      addConnection: 'Add connection',
      manageConnections: 'Manage connections',
      root: 'Root',
      accountAdmin: 'Account Admin',
      dualCredential: 'Management + User',
      controlCredential: 'Management key',
      brand: 'OpenViking',
      open: 'Studio settings',
      settings: 'Settings',
      language: 'Language',
      theme: 'Theme',
      light: 'Light',
      dark: 'Dark',
    },
    modes: {
      botManagement: 'VikingBot management',
      agentEvolution: 'Agent experience settings',
      management: 'Administration',
      workbench: 'Workbench',
      managementDescription:
        'Manage accounts, users, permissions and service configuration. Select a user to open their workbench.',
      back: 'Back',
      enterWorkbench: 'Open workbench',
      returnManagement: 'Manage team',
      selectUser: 'Select a user',
      selectUserDescription:
        'Select a user with a valid data credential before opening the workbench.',
      unavailable: 'Administration unavailable',
      unavailableDescription:
        'This connection does not provide administration access. Check your connection credentials.',
      devUnavailable: 'Administration is unavailable in dev mode',
      devUnavailableDescription:
        'This service uses dev authentication. Enable api_key mode in ov.conf to manage accounts, users, and server configuration.',
      checking: 'Checking permissions…',
      makeDefault: 'Use as default',
      isDefault: 'Default entry',
      configuration: 'Configuration',
      configurationDescription:
        'Manage OpenViking features for the current Account.',
      accountConfiguration: 'Account {{account}}',
      serverConfiguration: 'Server configuration',
      serverConfigurationHint:
        'Manage models, storage, and runtime parameters. Only server administrators can change these settings.',
      rootRequired: 'Service configuration requires a Root API Key.',
    },
    footer: {
      agentIntegrations: 'Agent Integrations',
      beta: 'Beta',
      connection: 'Connection Settings',
      gateway: 'Gateway',
      gatewayBeta: 'Gateway · Beta',
      docs: 'Documentation',
      github: 'GitHub',
      sdkApi: 'SDK & API',
      users: 'Users & Permissions',
      version: 'v{{version}}',
      versionTitle: 'OpenViking version',
    },
    header: {
      backToConfig: 'Back to workspace setup',
      chooseWorkspace: 'Choose workspace',
      currentUser: {
        account: 'Space',
        accountSummary: 'Space · {{account}}',
        keyUnavailable: 'User key unavailable',
        loadingUsers: 'Loading users',
        loadUsersFailed: 'Failed to load users',
        noUsers: 'No users in this account',
        openMenu: 'View current user {{user}}',
        retry: 'Retry',
        signedInAs: 'Current data identity',
        switchSuccess: 'User switched',
        switchAction: 'Switch user',
        switchUser: 'Switch user',
        unset: 'Not set',
        user: 'User',
        userId: 'User ID',
        userIdPlaceholder: 'Enter a User ID',
      },
      defaultTitle: 'OpenViking Studio',
    },
    navigation: {
      arranger: { title: 'Arrange' },
      compile: { title: 'Compile' },
      home: {
        title: 'Home',
      },
      crossDeviceVerify: {
        title: 'OAuth verify',
      },
      operations: {
        title: 'Operations',
      },
      requestLogs: {
        title: 'Request Logs',
      },
      monitoring: {
        title: 'Monitoring',
      },
      skills: {
        title: 'Skills',
      },
      agentExperience: {
        title: 'Agent Experience',
      },
      tasks: {
        title: 'Task Center',
      },
      watches: {
        title: 'Scheduled Sync',
      },
      retrieval: {
        title: 'Retrieval',
      },
      sessions: {
        title: 'Sessions',
      },
      filesystem: {
        title: 'Filesystem',
      },
    },
    sidebar: {
      groups: {
        services: 'Service management',
        operations: 'Activity',
        resources: 'Resources',
        settings: 'Settings',
        connections: 'Connections',
        workspace: 'Workspace',
      },
      loadingSessions: 'Loading...',
      noSessions: 'No sessions',
      workspaceGroupLabel: 'OpenViking Studio',
    },
  },
  monitoringPage: {
    title: 'Component monitoring',
    description: 'View real-time health for OpenViking components.',
    version: 'v{{version}}',
    refresh: 'Refresh',
    updatedAt: 'Updated at {{time}}',
    loading: 'Loading monitoring data...',
    loadFailed: 'Could not load monitoring data',
    health: {
      unknown: 'No data',
      healthy: 'Healthy',
      unhealthy: 'Unhealthy',
    },
    summary: {
      healthy: 'All components are healthy',
      unhealthy: 'Some components need attention',
      components: '{{healthy}} of {{total}} components healthy',
    },
    queue: {
      title: 'Task queue',
      noData: 'No queue data',
      queueName: 'Queue',
      processing: 'Active',
      pending: 'Pending',
      completed: 'Completed',
      processed: 'Processed',
      requeued: 'Requeued',
      errors: 'Errors',
      totalRow: 'Total',
      embedding: 'Embedding',
      semanticNodes: 'Semantic nodes',
      semantic: 'Semantic processing',
      externalParse: 'External parsing',
      addResource: 'Add resource',
      sessionCommit: 'Session commit',
      userDeletion: 'Delete user',
    },
    tabs: {
      label: 'Monitoring type',
      overview: 'Overview',
      queue: 'Task queue',
      vikingdb: 'VectorDB',
      models: 'Models',
      filesystem: 'Filesystem',
      lock: 'Locks',
      retrieval: 'Retrieval',
    },
    detail: {
      noData: 'No monitoring data',
      columns: {
        averageMs: 'Avg (ms)',
        calls: 'Calls',
        collection: 'Collection',
        completion: 'Completion',
        contextType: 'Context Type',
        count: 'Count',
        indexCount: 'Index Count',
        lastUpdated: 'Last Updated',
        maximumMs: 'Max (ms)',
        metric: 'Metric',
        minimumMs: 'Min (ms)',
        model: 'Model',
        operation: 'Operation',
        prompt: 'Prompt',
        provider: 'Provider',
        queries: 'Queries',
        status: 'Status',
        total: 'Total',
        value: 'Value',
        vectorCount: 'Vector Count',
      },
      descriptions: {
        queue: 'Resource processing, semantic generation, and session queues.',
        vikingdb: 'Vector storage and indexing service.',
        models: 'VLM, embedding, and rerank model services.',
        filesystem: 'OpenViking filesystem and mount services.',
        lock: 'Transaction locks and concurrency control.',
        retrieval: 'Context retrieval service.',
      },
      metrics: {
        averageLatency: 'Avg Latency (ms)',
        averageResults: 'Avg Results/Query',
        averageScore: 'Avg Score',
        maximumLatency: 'Max Latency (ms)',
        overallAverage: 'Overall Avg (ms)',
        rerankFallback: 'Rerank Fallback',
        rerankUsed: 'Rerank Used',
        scoreRange: 'Score Range',
        totalOperations: 'Total Operations',
        totalQueries: 'Total Queries',
        totalResults: 'Total Results',
        totalTime: 'Total Time (s)',
        zeroResultQueries: 'Zero-Result Queries',
        zeroResultRate: 'Zero-Result Rate',
      },
      statusText: {
        activeLocks: 'Active locks: {{count}}',
        conflicts: 'Conflicts: {{count}}',
        embeddingModels: 'Embedding Models:',
        filesystemError: 'Error retrieving filesystem statistics: {{error}}',
        filesystemUnavailable: 'No filesystem statistics available.',
        modelUsageUnavailable: 'No model usage data available.',
        mount: 'Mount: {{path}} (plugin: {{plugin}})',
        noCollections: 'No collections found.',
        noFilesystemOperations: 'No operation statistics recorded yet.',
        notInitialized: 'Not initialized.',
        queueUnavailable: 'No queue status data available.',
        rerankModels: 'Rerank Models:',
        retrievalUnavailable: 'No retrieval queries recorded.',
        staleLocksRemoved: 'Stale locks removed: {{count}}',
        vikingdbUnavailable: 'VikingDB manager not initialized.',
        vlmModels: 'VLM Models:',
        waitingLocks: 'Waiting locks: {{count}}',
      },
      values: {
        configured: 'Configured',
        error: 'Error',
        ok: 'OK',
        total: 'Total',
        unknown: 'Unknown',
      },
    },
    offline: {
      title: 'OpenViking is not connected',
      description:
        'Configure the server URL and credentials to view monitoring data.',
      action: 'Open connection settings',
    },
  },
  agentExperiencePage: {
    setup: {
      expand: 'Expand steps',
      collapse: 'Collapse',
      title: 'Give your Agent experience and evolution capabilities',
      connect: 'Connect OpenViking to your Agent',
      docs: 'View integration guide',
      install: 'Install the experience Skill for your Agent',
      hint: 'Run this command in your terminal and select your Agent when prompted.',
      copy: 'Copy install command',
      view: 'View command',
      copied: 'Install command copied',
      copyFailed: 'Copy failed. Expand the command and copy it manually.',
      enable: 'Enable Agent Evolution',
      enableHint:
        'Ask an account administrator to enable Agent Evolution so future session commits can generate experiences.',
    },
    title: 'Agent Experience',
    refresh: 'Refresh',
    searchPlaceholder: 'Search experiences',
    searchNoResults: 'No matching experiences',
    settings: {
      toggleLabel: 'Experience extraction',
      toggleHint:
        'Account {{account}} · Extract experiences and trajectories from new session commits.',
      title: 'Experience settings',
      description:
        'Agent Evolution switch for the target account. When off, new session commits in that account stop extracting experiences and trajectories.',
      scopeMismatch:
        'The API target account differs from the current account or cannot be confirmed. Changes are disabled. Use an administrator credential for the current account.',
      loading: 'Reading switch status...',
      loadFailed: 'Could not read switch status',
      statusEnabled: 'Enabled',
      statusDisabled: 'Disabled',
      statusEnabledHint:
        'Session commits extract experiences and trajectories.',
      statusDisabledHint:
        'While disabled no new experiences or trajectories are produced, and impact panels stay empty.',
      pending: 'Applying...',
      enabledToast: 'Agent Experience enabled',
      disabledToast: 'Agent Experience disabled',
      toggleFailed: 'Could not update the switch',
    },
    detail: {
      back: 'Back',
      contentLoading: 'Loading experience content...',
    },
  },
  skillsPage: {
    title: 'Skills',
    description:
      'View Agent skills available to the current user and workspace.',
    add: {
      title: 'Import Skill',
      scope: 'Save to directory',
      targets: { user: 'Personal', agent: 'Shared' },
      upload: 'Upload file',
      uploadTab: 'Upload file',
      githubTab: 'GitHub link',
      dropzone: 'Click or drag a Skill file here to upload',
      invalidFile: 'Choose one non-empty Markdown file.',
      invalidGithub: 'Enter a GitHub repository or Skill directory URL.',
      noSkills: 'No Skills found at this URL.',
      selectSkill: 'Select a Skill to import',
      ambiguousSkill:
        'Use a direct link to the Skill directory to distinguish duplicate folder names.',
      cancel: 'Cancel',
      submit: 'Confirm',
      processingButton: 'Processing…',
      removeFile: 'Remove file {{fileName}}',
      warnings: 'Validation notes',
      validation: {
        yaml_format: 'Check the YAML frontmatter in SKILL.md.',
        yaml_format_detail:
          'Check the YAML frontmatter in SKILL.md: {{detail}}',
        name_required: 'Add a name to the YAML frontmatter.',
        description_required: 'Add a description to the YAML frontmatter.',
        name_matches_directory: 'The name must match the Skill directory name.',
        name_max_length: 'The name must be 64 characters or fewer.',
        name_allowed_characters:
          'The name can only contain letters, numbers, underscores, and hyphens.',
        description_max_length:
          'The description must be 1,024 characters or fewer.',
        body_max_lines: 'The body of SKILL.md exceeds 500 lines.',
      },
      failed: 'Could not add Skill',
      processingFailed: 'Background processing failed',
      processing: 'Submitted and processing in the background',
      completed: 'Skill added and processing completed',
      taskId: 'Task ID',
      close: 'Close',
      another: 'Add another',
      validating: 'Validating…',
      adding: 'Submitting…',
    },
    refresh: 'Refresh',
    loading: 'Loading skills...',
    empty: 'No skills available',
    emptyDescription:
      'User and shared skills will appear in separate tabs after they are added.',
    emptyScope: 'No {{scope}} available',
    emptyScopeDescription:
      'Skills in this scope will appear here after they are added.',
    loadFailed: 'Could not load skills',
    networkError:
      'Could not connect to the OpenViking service. Check the server URL and connection status.',
    connectionSettings: 'Open connection settings',
    detail: 'Details',
    openFilesystem: 'Open in Filesystem',
    viewDetail: 'View {{name}} details',
    detailLoading: 'Loading skill details...',
    detailLoadFailed: 'Could not load skill details',
    directory: 'Directory',
    none: 'None',
    metrics: {
      files: 'Files',
      scope: 'Scope',
    },
    sections: {
      allowedTools: 'Allowed tools',
      content: 'SKILL.md',
      description: 'Description',
      files: 'Files',
      overview: 'Overview',
      tags: 'Tags',
    },
    scopes: {
      user: 'User skill',
      agent: 'Shared skill',
    },
    tabs: {
      agent: 'Shared skills',
      label: 'Skill scope',
      user: 'User skills',
    },
  },
  tasksPage: {
    backToWorkbench: 'Back to workbench',
    labels: {
      timing: 'Duration',
      totalDuration: 'Total Time',
      processingNotStarted: 'Not started',
      processingDurationHelp:
        'Processing time is wall-clock time after at least one Work is claimed by a worker, including model calls, I/O, downstream waits, and backoff; overlapping workers count once. Waiting time is total time minus processing time, mainly queue and scheduling gaps.',
      processingDuration: 'Processing Time',
      waitingDuration: 'Waiting Time',
      timingUnavailable: 'Not recorded',

      missingResource: 'Missing resource ID for task',
      requeueFailed: 'Re-queue failed',
      requeueSubmitted: 'Re-queue request submitted successfully!',
      successRate: 'Success Rate',
      avgDuration: 'Avg Total Duration',
      avgProcessingTime: 'Finished tasks only, including queue time',
      totalTasks: 'Total Tasks',
      activePending: 'Active/Pending',
      runningPending: 'Running / Pending Workloads',
      taskQueueStatus: 'Task Queue Status',
      processQueueStatus: 'Process Queue Status',
      queuePipeline: 'Queue Pipeline',
      duration: 'Total Duration (incl. queue)',
      taskSummary: 'Total {{total}} ({{failed}} failed)',
      taskCount: 'Tasks: {{count}}',
      completedTasks: 'Completed: {{count}}',
      serialFlow: 'Sequential process flow',
      parallelBatch: 'Parallel process batch',
      serialBatch: 'Sequential process batch',
      latestPerResource: 'Latest per Resource',
      individualTasks: 'Individual Tasks',
    },
    retry: {
      noPendingMessages:
        'No new task created: this session has no pending messages',
      commitSkipped: 'No new task created: this session commit was skipped',
    },
    title: 'Task Center',
    description:
      'Track background work such as resource processing, session commits, and reindexing.',
    refresh: 'Refresh',
    loading: 'Loading tasks...',
    empty: 'No background tasks',
    emptyDescription:
      'Asynchronous work will appear here with its status and update time.',
    emptyFiltered: 'No matching tasks',
    emptyFilteredDescription: 'Adjust or clear the filters to see other tasks.',
    loadFailed: 'Could not load tasks',
    detail: {
      title: 'Task details',
      loading: 'Loading task details...',
      loadFailed: 'Could not load task details',
      retry: 'Retry',
      openLabel: 'View details for task {{taskId}}',
      fields: {
        status: 'Task status',
        type: 'Task type',
        stage: 'Current stage',
        resource: 'Resource',
        createdAt: 'Created',
        updatedAt: 'Updated',
      },
      error: 'Failure reason',
      result: 'Result',
      noResultRunning: 'Task in progress',
      noResultRunningDescription:
        'No final result is available yet. See the reported stages and execution log above.',
      noResultPending: 'Task queued',
      noResultPendingDescription:
        'The task has not started yet. Reported stages and execution events will appear when available.',
      noResultCompleted: 'Task completed',
      noResultCompletedDescription:
        'This task did not return a displayable result.',
      noResult: 'No result yet',
      noResultDescription:
        'Results returned by the API will appear here when the task completes.',
      noResultFailedDescription:
        'This task did not return a result. See the failure reason above.',
      noResultCancelledDescription:
        'This task was cancelled before it returned a result.',
    },
    events: {
      title: 'Task execution log',
      description:
        'Reported task events. Times show when the backend recorded each event.',
      created: 'Task registered',
      statusChanged: 'Task status changed to {{status}}',
      stageChanged: 'Reported stage changed to {{stage}}',
      errorRecorded: 'Backend recorded an error',
      waitingForDescendants:
        'Unfinished work remains; waiting for owned work to settle',
      stageContext: 'Last reported stage: {{stage}}',
      operation: 'Operation: {{operation}}',
      partial: 'Only events recorded after tracking began are available.',
      truncated: '{{count}} earlier events were truncated.',
      unsupported: 'The server did not provide task events.',
      empty: 'No execution events were recorded for this task.',
      copy: 'Copy events',
      copied: 'Events copied',
      copyFailed: 'Could not copy events',
      context: 'Current task context',
    },
    filters: {
      label: 'Filter',
      type: 'Task type',
      status: 'Task status',
      allTypes: 'All types',
      allStatuses: 'All statuses',
      clear: 'Clear filters',
    },
    actions: {
      retrigger: 'Re-trigger Task',
    },
    pipeline: {
      steps: 'Pipeline Steps',
      duration: 'Duration',
      count: '{{count}} items',
      status: {
        completed: 'Completed',
        running: 'Running',
        failed: 'Failed',
        pending: 'Pending',
      },
      step: {
        sessionPersistence: 'Session Persistence',
        sessionCommit: 'Session Commit',
        connectorAuth: 'Connector Auth',
        resourceFetching: 'Resource Fetching',
        externalParse: 'Document Parsing',
        semantic: 'Semantic Processing',
        embedding: 'Vector Embedding',
      },
    },
    pagination: {
      next: 'Next',
      page: 'Page {{page}}',
      pageSize: 'Rows per page',
      pageSizeValue: '{{count}} per page',
      previous: 'Previous',
      scope:
        'Showing the latest {{count}} tasks (the API returns at most {{limit}})',
    },
    table: {
      task: 'Task',
      type: 'Type',
      resource: 'Resource',
      createdAt: 'Created',
      status: 'Status',
    },
    status: {
      cancelled: 'Cancelled',
      cancelling: 'Cancelling',
      completed: 'Completed',
      failed: 'Failed',
      pending: 'Pending',
      running: 'Running',
      unknown: 'Unknown',
    },
    types: {
      compile: 'Compile',
      session_commit: 'Session commit',
      add_resource: 'Resource processing',
      add_skill: 'Skill import',
      connector_import: 'Connector import',
      admin_reindex: 'Reindex',
      snapshot_restore_reindex: 'Snapshot reindex',
    },
  },
  watchesPage: {
    title: 'Scheduled Sync',
    description:
      'Keep remote resources current with recurring Watch tasks and manage their schedules.',
    refresh: 'Refresh',
    add: 'Add',
    adding: 'Adding...',
    loading: 'Loading scheduled syncs...',
    loadFailed: 'Could not load scheduled syncs',
    empty: 'No scheduled syncs',
    emptyDescription:
      'Add a remote resource and enable scheduled sync to get started.',
    never: 'Not synced yet',
    cancel: 'Cancel',
    save: 'Save',
    creation: {
      title: 'Creating scheduled sync',
      description:
        'The resource was submitted in the background. The list will refresh automatically.',
    },
    columns: {
      resource: 'Resource',
      source: 'Source',
      status: 'Status',
      interval: 'Interval',
      lastRun: 'Last sync',
      nextRun: 'Next sync',
      actions: 'Actions',
    },
    status: {
      active: 'Enabled',
      disabled: 'Disabled',
    },
    actions: {
      trigger: 'Sync now',
      syncing: 'Syncing...',
      disable: 'Disable',
      enable: 'Enable',
      more: 'More',
      history: 'Processing history',
      edit: 'Edit',
      delete: 'Delete',
    },
    interval: {
      minutes_one: 'Every minute',
      minutes_other: 'Every {{count}} minutes',
      hours_one: 'Every hour',
      hours_other: 'Every {{count}} hours',
      days_one: 'Every day',
      days_other: 'Every {{count}} days',
    },
    addDialog: {
      title: 'Add scheduled sync',
      description:
        'Add a remote resource and configure how often OpenViking checks for updates.',
    },
    editDialog: {
      title: 'Edit scheduled sync',
      interval: 'Interval (minutes)',
      intervalHint: 'For example, 60 for hourly or 1440 for daily.',
      reason: 'Reason (optional)',
      reasonPlaceholder: 'Why should this resource stay synchronized?',
      instruction: 'Processing instruction (optional)',
      instructionPlaceholder:
        'Special processing instructions for this resource.',
    },
    deleteDialog: {
      title: 'Delete scheduled sync?',
      description:
        'The resource {{uri}} will remain available, but it will no longer update automatically.',
    },
    history: {
      title: 'Processing history',
      description:
        'Background tasks filtered by this resource. Results may include the initial import, manual processing, and scheduled syncs.',
      loading: 'Loading processing history...',
      loadFailed: 'Could not load processing history',
      empty: 'No processing history',
      emptyDescription:
        'No background processing tasks were found for this resource.',
      stage: 'Stage',
    },
    toast: {
      creating: 'Creating scheduled sync. Please wait...',
      created: 'Scheduled sync added',
      createTimeout: 'The new task is not visible yet. Refresh again shortly.',
      updated: 'Scheduled sync updated',
      triggered: 'Sync scheduled',
      deleted: 'Scheduled sync deleted',
    },
  },
  accountSwitcher: {
    scope: {
      managementCredential: 'Current management credential',
      managementAccount: 'Current managed Account',
      rootManagement: 'Root API Key',
      accountManagement: 'Account Admin API Key',
      checkingManagement: 'Verifying management credential…',
      trustedManagement: 'Trusted authentication (Root)',
      devManagement: 'Development mode',
      unverifiedManagement: 'Unverified management credential',
      assertedIdentity:
        'The current identity is supplied by the server authentication mode.',
      savedAccounts: 'Saved Accounts',
      savedAccountsHint: 'Accounts with API Keys saved on this device.',
      savedUsersHint: 'Only User API Keys saved on this device are listed.',
      noSavedUsers: 'No saved User API Key for this Account.',
      addUserKey: 'Configure User API Key',
      userCredential: 'User API Key',
      createDescription:
        'Create an Account and its first administrator, then switch to that Account for management.',
      searchConnections: 'Search connection configurations',
      noConnections: 'No matching connection configurations',
      switchAccount: 'Switch Account',
      switchUser: 'Switch User ID',
      searchUsers: 'Search User IDs',
      usersInAccount: 'Saved User API Keys · {{account}}',
      trustedUsersInAccount: 'User IDs · {{account}}',
      useTrustedUser: 'Switch to {{user}}',
      loadingUsers: 'Loading users…',
      noUsers: 'No matching users in this Account',
      accountBound:
        'This credential is restricted to the current Account. Use a Root connection to select another Account.',
      userBound:
        'This credential can only use the current User ID. Select a connection authorized to manage users to switch identities.',
      loadFailed: 'Could not load the list.',
      retry: 'Retry',
    },
    accountsConnectFirst:
      'Select a saved identity to connect to this service before browsing its accounts.',
    accountsChecking: 'Checking account management access…',
    accountsRootRequired:
      'Configure a Root API Key in Connection Settings to browse and switch server accounts. Saved identities remain available in the adjacent tab.',
    servicesSearch: 'Search services',
    identitiesSearch: 'Search saved identities',
    identities: 'Saved Identities',
    connected: 'Connected',
    noConnections: 'No matching services',
    noIdentities: 'No saved identities for this service',
    backToServices: 'Back to services',
    accountSettings: 'Account Settings',
    manageConnections: 'Manage Connections',
    create: 'Add Account',
    connections: {
      add: 'Add Connection',
      savedOnly: 'Connections saved in Connection Settings',
      switch: 'Switch connection',
      title: 'Saved connections',
    },
    serverAccountsTitle: 'Accounts',
    provider: {
      hosted: 'VolcEngine Hosted',
      opensource: 'Open source',
    },
    hosted: {
      currentWorkspace: 'Current space',
    },
    dialog: {
      accountLabel: 'Account',
      accountPlaceholder: 'team-account',
      adminLabel: 'Initial admin user',
      cancel: 'Cancel',
      description:
        'Create a workspace and its first administrator. Studio switches to it after creation.',
      submit: 'Create and switch',
      title: 'Create account',
    },
    empty: 'No matching accounts',
    errors: {
      loadAccounts: 'Could not load accounts',
      noCreatedKey:
        'The account was created, but the server did not return a data credential.',
      noUsableKey:
        'This account has no plaintext user API key available for data access.',
      noUsers: 'This account has no available users.',
    },
    loading: 'Loading accounts...',
    manualSwitch: {
      description:
        'The server did not expose a plaintext credential for {{account}}. Enter a User API Key from that account.',
      hint: 'Studio only verifies the key and switches the active data identity. It will not modify or rotate the server credential.',
      keyLabel: 'User API Key',
      keyPlaceholder: 'Paste a User API Key for the target account',
      manageOnly: 'Manage without a User Key',
      submit: 'Verify and switch',
      title: 'Enter a User API Key',
    },
    memberCount: '{{count}} users',
    searchPlaceholder: 'Search accounts',
    toast: {
      created: 'Created and switched to {{account}}',
      createdSwitchFailed:
        'Created {{account}}, but data identity switching failed: {{error}}. The Account remains available for management.',
      managementSwitched:
        'Switched management to {{account}}. Select or create a User Key before opening tenant data.',
      switched: 'Switched to {{account}}',
    },
    unset: 'No account selected',
  },
  common: {
    ui: {
      close: 'Close',
      loading: 'Loading',
      pagination: 'Pagination',
      previous: 'Previous',
      next: 'Next',
      previousPage: 'Go to previous page',
      nextPage: 'Go to next page',
      morePages: 'More pages',
      sidebar: 'Sidebar',
      mobileSidebar: 'Mobile navigation sidebar',
      toggleSidebar: 'Toggle Sidebar',
    },
    action: {
      cancel: 'Cancel',
      saveConnection: 'Save Connection',
      showAdvancedIdentityFields: 'Show Advanced Identity Fields',
    },
    errorBoundary: {
      description:
        'An unhandled exception occurred while rendering the route. Try again first; if it persists, inspect the error details below.',
      reload: 'Reload Page',
      retry: 'Retry',
      title: 'Something went wrong',
    },
    language: {
      current: 'Current',
      label: 'Language',
    },
    theme: {
      toggle: 'Toggle theme',
    },
  },
  connection: {
    devMode: {
      description:
        'This server provides identity automatically, so account, user, and API key are usually not required.',
      title: 'Server-managed identity',
    },
    dialog: {
      title: 'Connection & Identity',
    },
    identitySummary: {
      dev: 'Server-managed identity',
      named: '{{identity}}',
      unset: 'Identity not set',
    },
    fields: {
      accountId: {
        label: 'Account',
        placeholder: 'default',
      },
      apiKey: {
        label: 'API Key',
        placeholder: 'Enter X-API-Key or Bearer token',
      },
      adminApiKey: {
        label: 'Admin API key',
        placeholder: 'Root or account-admin key',
      },
      baseUrl: {
        label: 'Service URL',
        placeholder: 'http://127.0.0.1:1933',
      },
      credentials: {
        title: 'Identity & Credentials',
      },
      dataApiKey: {
        label: 'User API key',
      },
      userId: {
        label: 'User',
        placeholder: 'default',
      },
    },
    errors: {
      identitySwitchUnsupported:
        'The current server mode does not support identity switching.',
      credentialMismatch:
        'The selected credential does not match the target account and user.',
      rootRequired:
        'Only a validated Root credential can switch management accounts.',
    },
  },
  settings: {
    gatewayConnection: {
      title: 'Sign in to OpenViking Gateway',
      openvikingUrl: 'This gateway uses OpenViking at {{url}}',
      apiKey: 'OpenViking API key',
      keyHint: 'A user, account admin or root API key all work.',
      wrongKey:
        "Gateway keys (ovgw_) and gateway management keys (ovgm_) can't be used to sign in. Enter an OpenViking API key.",
      invalidKey:
        'OpenViking rejected this API key. Check the key and try again.',
      unreachable:
        "The gateway can't reach OpenViking ({{url}}). Make sure OpenViking is running and the gateway's openviking_url (in gateway.conf or OPENVIKING_GATEWAY_OPENVIKING_URL) points to it, then try again.",
      gatewayUnreachable:
        "Can't reach this gateway. Make sure it is running, then try again.",
      connect: 'Sign in',
      connecting: 'Signing in…',
    },
    pageTitle: 'Settings',
    tabs: { connection: 'Connection', configuration: 'Server configuration' },
    models: {
      vlmSection: 'VLM models',
      embeddingSection: 'Embedding models',
      editAction: 'Edit',
      deleteAction: 'Delete',
      categoryCount: '{{category}} ({{count}})',
      designDescription:
        'OpenViking uses VLM models to understand content and generate summaries, and Embedding models to build indexes. Models in each category are tried in order; drag to change priority.',
      thinkingColumn: 'Thinking',
      statusColumn: 'Status',
      thinkingOn: 'On',
      thinkingOff: 'Off',
      rowUntested: 'Not tested',
      rowTesting: 'Testing',
      rowHealthy: 'Healthy',
      rowFailed: 'Failed',
      providerNames: {
        volcengine: 'Volcengine Ark',
        openai: 'OpenAI',
        azure: 'Azure OpenAI',
        kimi: 'Kimi',
        glm: 'GLM',
        litellm: 'LiteLLM',
        'openai-codex': 'OpenAI Codex',
      },

      editMode: 'Editing mode',
      formMode: 'Form editor',
      fileMode: 'File editor',
      fileContent: 'ov.conf JSON',
      validateFailed: 'Configuration validation failed.',
      validating: 'Validating...',
      fileScope:
        'Both editors share one configuration draft. Form edits cover VLM and Embedding; the file editor covers the full configuration as standard JSON. Web Studio does not support environment variable configuration. If your configuration uses environment variables, maintain ov.conf directly on the server. Saving updates ov.conf and requires a server restart. It does not restart the service or update runtime overrides.',
      invalidJsonObject: 'Enter a valid JSON object',
      copyModelId: 'Copy model ID',
      copied: 'Model ID copied',
      copyFailed: 'Copy failed',
      hasOverrides: 'Runtime overrides present',
      more: 'More actions',
      fileLocation: 'File location',
      readOnlyStatus: 'Read-only',
      pendingRestart: 'Restart pending',
      inSync: 'Matches running settings',
      discardAll: 'Discard changes',
      saveAll: 'Save configuration',
      reloadFile: 'Reload file (discard unsaved edits first)',
      restartRequired:
        'File settings differ from running settings. Restart the server to apply them.',
      fileReadOnly:
        'The configuration file is read-only. Saving is unavailable.',
      overrideWarning:
        'Runtime overrides detected; these may still take precedence after restart:',
      parameters: 'Model parameters',
      advanced: 'Advanced settings',
      environmentObject:
        'This configuration contains environment references or escaped reference symbols. The form is read-only. Web Studio does not support environment variable configuration. If your configuration uses environment variables, maintain ov.conf directly on the server.',
      embeddingContract:
        'Model identity, dimensions and input type are fixed at account creation.',
      fields: {
        provider: 'Provider',
        text_source: 'Embedding text source',
        dimension: 'Dimensions',
        input: 'Input type',
        query_param: 'Query task',
        document_param: 'Document task',
        version: 'Model version',
        model: 'Model ID',
        api_key: 'API Key',
        api_base: 'API URL',
        api_version: 'API version',
        ak: 'Access Key',
        sk: 'Secret Key',
        host: 'Host',
        region: 'Region',
        timeout: 'Request timeout (seconds)',
        thinking: 'Thinking',
        max_input_tokens: 'Input token limit',
        extra_headers: 'Extra headers (JSON)',
        max_retries: 'Retries',
        max_concurrent: 'Concurrency limit',
        circuit_breaker: 'Circuit breaker (JSON)',
        failback_timeout_seconds: 'Failback interval (seconds)',
        failback_request_count: 'Failback request count',
      },
      listModel: 'Model ID',
      dimension: 'Dimensions',
      dense: 'Dense',
      sparse: 'Sparse',
      hybrid: 'Hybrid',
      connectionTest: {
        action: 'Test connection',
        testing: 'Testing…',
        hint: 'Sends a small model request from the OpenViking server and may incur usage. Does not save the draft or switch running models.',
        unsupported: 'Connection testing is unavailable for this provider.',
        success: 'Connected: model returned a valid result ({{ms}} ms).',
        network:
          'The OpenViking server could not reach the model service. Check the URL, network or TLS.',
        timeout:
          'Test timed out after 25 seconds. Check the network and model response time.',
        invalidResponse: 'The model service did not return a valid result.',
        invalid_request: 'Invalid model configuration or request parameters.',
        authentication_error:
          'The model service rejected the API key. Check whether it is correct or expired.',
        permission_denied: 'This key cannot access the selected model.',
        rate_limit_error: 'Model service rate limit reached. Retry later.',
        quota_exhausted:
          'Model service quota exhausted. Check the plan or balance.',
        model_not_found: 'Model or endpoint not found. Check the model ID.',
        failed:
          'Could not complete the test. Check the connection configuration and retry.',
        input_too_large: 'The model service rejected the input size.',
        content_safety:
          'The model service content policy rejected the request.',
      },
      dragToReorder: 'Drag to reorder {{model}}',
      dragHint: 'Drag to reorder, or use the up and down arrow keys.',
      thinkingHint:
        'Shared by all VLM models. Requires model/provider support; takes effect after saving and restarting.',
      priority: 'Order',
      preferred: 'Preferred',
      backup: 'Backup',
      priorityHint:
        'The first entry is preferred; later entries are failover connections. This does not indicate the connection currently in use.',
      actions: 'Actions',
      moveUp: 'Move up',
      moveDown: 'Move down',
      view: 'View model',
      edit: 'Edit model',
      editorTitle: '{{action}} {{kind}} model',
      addAction: 'Add',
      vlmDescription:
        'VLM models understand images and documents, and generate summaries and memories.',
      embeddingDescription: 'Embedding models build content indexes.',
      inputPlaceholder: 'Enter a value',
      defaultAddressHint: 'Leave blank to use the provider’s default address',
      addModel: 'Add model',
      serverSource: 'ov.conf',
      unsaved: 'Unsaved',
      providerDefault: 'Provider default URL',
      notSet: 'Not set',
      empty: 'No model settings',
      showKey: 'Show API key',
      hideKey: 'Hide API key',
      close: 'Close',
      dismiss: 'Cancel',
      apply: 'Confirm changes',
      confirmRemove: 'Remove this model configuration?',
      vlmType: 'VLM',
      embeddingType: 'Embedding',
      loading: 'Loading model settings...',
      rootRequired:
        'Connect with a ROOT management credential to configure models.',
      loadFailed:
        'Could not load model settings. Check the connection, permissions and server version.',
      retry: 'Retry',
      model: 'Default model ID',
      provider: 'Provider',
      selectProvider: 'Select a provider',
      customProvider: 'Custom (OpenAI compatible)',
      apiKey: 'API key',
      apiBase: 'API URL',
      remove: 'Remove credential',
      saving: 'Saving...',
      saved: 'Saved to ov.conf. Restart the server to apply changes.',
      saveAndRestart: 'Save and restart',
      restartService: 'Restart service',
      restarting: 'Restarting the service, waiting for the connection…',
      restarted: 'Service restarted and configuration reloaded.',
      restartRolledBack:
        'Startup with the new configuration failed. The previous running configuration was restored and the service restarted.',
      restartFailed:
        'Could not confirm the restart. Check the service status and current configuration. If the address, port or ROOT credential changed, update connection settings and retry.',
      restartUnsupported:
        'This launch mode does not support remote restart. Restart through your deployment platform.',
      saveFailed:
        'Could not save. Check the model parameters and permissions, then retry.',
    },
    acl: {
      page: {
        advanced: 'Advanced settings',
        aboutLevels: 'About permission levels',
        title: 'Resource permissions',
        description:
          'Browse shared resource directories and manage access to each one.',
        path: 'Current directory',
        back: 'Go to parent directory',
        listFailed: 'Could not load directory',
        parentAclFailed:
          'Could not load permissions for the current directory. Changes to subdirectory permissions are unavailable until you retry.',
        emptyDirectory: 'No subdirectories here.',
        nameColumn: 'Name',
        controlTitle: 'Directory access control',
        inheritanceHint:
          'Directories inherit their parent’s permissions unless configured separately. Space administrators always have access.',
        directoryColumn: 'Shared directory',
        accessColumn: 'Who can access',
        permissionColumn: 'Permission',
        groupName: '{{name}} group',
        ruleColumn: 'Permission rule',
        granteesColumn: 'Grants on this directory',
        actionsColumn: 'Actions',
        unreadable: 'Unable to load',
        noGrantees: 'No direct grants',
        editAction: 'Edit permissions',
        manageAction: 'Manage permissions',
        limitFor: 'Restrict access to {{directory}}',
        restoreInheritanceTitle: 'Inherit permissions from the parent again?',
        restoreInheritanceWarning:
          'Parent directory grants will apply again. Grants added on this directory will remain.',
        disableLimitTitle: 'Clear direct grants and restore inheritance?',
        disableLimitWarning:
          'Direct grants on this directory will be cleared and parent permissions inherited again. Separate permissions on child directories remain.',
        editDirectory: 'Who can access {{directory}}',
        whoCanAccess: 'Grant access to these users or groups',
        grantScope:
          'Permissions set here apply to this directory and its descendants by default. A child directory can have different rules.',
        advancedRules: 'Parent permissions and other settings',
        parentAccess: 'Parent directory grants',
        parentGrantsActive:
          '{{count}} additional parent grants apply here. Open “Parent permissions and other settings” to review them.',
        parentGrantsInactive:
          '{{count}} parent grants exist, but this directory has stopped inheriting them.',
        unavailable:
          'This page requires account administrator or Root management credentials. Check connection settings.',
      },
      title: 'Access permissions',
      accountTitle: 'Resource access control · {{account}}',
      accountHint:
        'Applies to shared resources in this Account. When disabled, ACL checks are skipped. When enabled, the shared root grants everyone management access. Descendants inherit by default and can restrict access separately.',
      enableAction: 'Enable access control',
      disableAction: 'Disable access control',
      enabled: 'Enabled',
      disabled: 'Disabled — resource ACL grants are not enforced',
      enableTitle: 'Enable resource access control?',
      disableTitle: 'Disable resource access control?',
      enableWarning:
        'Enable ACL for Account {{account}}? The shared root always grants everyone management access; these permissions cannot be changed. New resources inherit parent permissions by default, with no extra grants for their creator. Existing ACLs take effect.',
      disableWarning:
        'Disable ACL for Account {{account}}? All configured resource ACLs stop being enforced. Resources follow the original sharing rules, which may expand access. Stored grants are retained.',
      saved: 'Permissions updated',
      failed: 'Could not update permissions',
      confirm: 'Confirm',
      parentGrantsLabel: 'Parent directory grants',
      parentIncluded: 'Includes parent grants',
      parentExcluded: 'Excludes parent grants',
      includeParent: 'Include parent grants',
      excludeParent: 'Exclude parent grants',
      limitAccess: 'Restrict access',
      inheritParent: 'Inherit parent grants',
      inheritHelpLabel: 'About inheriting parent grants',
      inheritHelp:
        'When enabled, parent grants and grants added here both apply. When disabled, only grants added here apply. Switching does not delete direct grants. Descendants inherit this directory’s effective permissions by default.',
      limitTitle: 'Restrict access to this directory?',
      limitWarning:
        'This directory will stop inheriting parent grants. Existing direct grants, including Everyone grants, remain active. Review these grants after switching. Account administrators retain access.',
      peopleWithAccess: 'People and groups with access',
      grantSubjectColumn: 'User / group',
      grantLevelColumn: 'Permission',
      effectiveLevel: 'Effective: {{level}}',
      grantSourceColumn: 'Source',
      accountAdministrators: 'Account administrators',
      administratorRole: 'System role',
      administratorSource: 'Account administrator access',
      removeFor: 'Remove direct grant for {{principal}}',
      defaultRule: 'Inherits parent permissions by default',
      onlyAdmins: 'No grants yet; account administrators can still access',
      directSource: 'Direct grant',
      inheritedSource: 'Inherited grant',
      directAndInheritedSource: 'Inherited + direct grant',
      adminCredentialIdentity:
        'Permission management uses the account administrator credential for {{account}}. Resource browsing still uses the current user.',
      identity:
        'Resource operations use the current data identity: {{account}} / {{user}}.',
      loadFailed: 'Could not load resource permissions',
      accessHint:
        'The current data identity needs resource management access. In API Key mode, use an Account Admin user key, not a Root key.',
      retryHint:
        'The request failed. Retry, or inspect the error details if it persists.',
      recovery: {
        dataIdentityTitle: 'Select an account administrator identity',
        dataIdentityDescription:
          'The Root key manages accounts and users. Browsing resource permissions requires an account administrator data identity. Select an identity below to continue.',
        loadFailed: 'Failed to load account administrators.',
        switchFailed: 'Failed to switch user.',
        title: 'Switch to a user with permission',
        description:
          'This panel manages access to the current resource. Your user cannot read its grants. Switch to an account administrator to add users or groups with read, write, or manage access.',
        scope:
          'Switching also changes the user identity used throughout Web Studio to browse and operate on resources.',
        unsupported:
          'This connection mode does not support switching users here. Check your connection settings.',
        noAdmins:
          'No account administrators are available. Check user roles in Users & Permissions, or ask someone with resource management access to grant permission.',
        admin: 'Account administrator',
        selectAdmin: 'Select an account administrator',
        key: 'Administrator user API key',
        keyHint:
          'The server did not return a key for this user. Enter their existing API key. A Root key cannot be used here.',
        switch: 'Switch user and load permissions',
        switching: 'Switching…',
        switched:
          'User switched. Select a directory to continue managing permissions.',
        retryAccess: 'Check access again',
        details: 'Error details',
        scopeTitle: 'About switching identity',
        users: 'Go to Users & Permissions',
      },
      modes: {
        none: 'Inherited by default',
        inherit: 'Inherited permissions',
        restricted: 'Custom permissions',
      },
      modeDescriptions: {
        none: 'No permissions are configured on this directory. It inherits parent permissions by default.',
        inherit:
          'Parent grants and grants added here both apply, including to descendant directories and files by default. A descendant can stop inheritance.',
        restricted:
          'This directory does not use parent grants. Grants added here still apply to descendant directories and files unless a descendant stops inheritance.',
      },
      levels: {
        read: 'View',
        write: 'Edit',
        manage: 'Manage',
      },
      levelHint:
        'View: read and search. Edit: create, modify, delete or move files. Manage: edit permissions and delete or move directories; directory operations also check the entire subtree.',
      direct: 'Grants added to this directory',
      inherited: 'Grants from parent directories',
      noDirect:
        'No direct grants have been added. Users may still have access through parent grants when inheritance is enabled.',
      noInherited: 'No inherited grants.',
      inheritedHint:
        'These grants apply here and to descendant directories and files by default. Edit them in the parent directory.',
      inheritedInactive:
        'These parent grants remain stored but do not apply here or to descendants through this directory.',
      inactive: 'Inactive',
      adminHint:
        'Account administrators always retain management access, even when no grants are listed.',
      indexHint:
        'Changing permissions requires an indexed resource. Wait for indexing to finish before configuring newly created resources.',
      levelFor: 'Permission for {{principal}}',
      remove: 'Remove grant',
      restoreInheritance: 'Restore parent permissions',
      restrict: 'Stop inheriting parent permissions',
      restrictTitle: 'Stop inheriting parent directory permissions?',
      restoreTitle: 'Restore parent directory permissions?',
      restrictWarning:
        'Parent grants will stop applying to this directory and its contents. Only grants added here and account administrators will have access.',
      restoreWarning:
        'Parent grants will apply to this directory and its contents again.',
      removeWarning:
        'Remove the direct grant for {{principal}}? Access may remain through inherited grants, groups, or an Everyone grant. Removing a grant does not change the inheritance mode.',
      subjectType: 'Grant to',
      subjects: {
        user: 'User',
        group: 'User group',
        everyoneShort: 'All users',
        everyone: 'Everyone in this Account',
      },
      everyone: 'Everyone in this Account',
      search: 'Search users or groups',
      subject: 'User or group',
      selectSubject: 'Select a user or group',
      noCandidates: 'No matching users or groups.',
      candidatesFailed: 'Could not load grant candidates',
      level: 'Permission level',
      addGrant: 'Add permission',
      backToGrants: 'Back to permissions',
      confirmGrant: 'Grant {{level}} access to {{count}} selected',
      confirmEveryoneGrant: 'Grant {{level}} access to all users',
    },
    groups: {
      userLabel: 'User ({{total}})',
      groupLabel: 'Group ({{total}})',
      memberColumn: 'Members',
      total: '{{count}} groups',
      navigation: 'Users & Permissions',
      usersTab: 'Users',
      title: 'User groups',
      description: 'Manage groups and members in the current account.',
      id: 'Group ID',
      count: 'Members',
      actions: 'Actions',
      create: 'Create Group',
      idHint:
        'A unique ID within this Account. It cannot be renamed after creation.',
      manage: 'Manage members',
      delete: 'Delete group',
      deleteDescription:
        'Delete {{group}} and remove its memberships? User accounts are kept. Existing resource ACL references are not removed. Recreating this ID may reactivate those grants.',
      empty: 'No user groups yet.',
      notJoined: 'No groups',
      search: 'Search Group ID',
      members: 'Members of {{group}}',
      memberHint:
        'Membership changes affect subsequent requests. Other grants may still allow access after removal.',
      add: 'Add',
      remove: 'Remove',
      searchUsers: 'Search existing users to add',
      currentMembers: 'Current members',
      candidates: 'Account users',
      noMembers: 'This group has no members.',
      noUsers: 'No matching users.',
      created: 'User group created',
      deleted: 'User group deleted',
      updated: 'Group membership updated',
      failed: 'Operation failed',
      loadFailed: 'Could not load data',
      previous: 'Previous',
      next: 'Next',
      page: 'Page {{page}} of {{pages}}',
    },
    actions: {
      addAccount: 'Add account',
      addUser: 'Add user',
      cancel: 'Cancel',
      changeRole: 'Change the role for {{user}}',
      confirmDeleteAccount: 'Delete account permanently',
      confirmRemoveUser: 'Delete user',
      confirmRoleChange: 'Confirm change',
      copy: 'Copy',
      currentIdentity: 'Current identity',
      deleteAccount: 'Delete account',
      refresh: 'Refresh',
      regenerate: 'Regenerate',
      removeUser: 'Delete {{user}}',
      save: 'Save',
      switchIdentity: 'Switch identity',
      use: 'Use',
    },
    connection: {
      accountListLimited:
        'This key cannot list all accounts, but it can still manage the selected account if it has account-admin access.',
      adminError: 'Could not verify the Root API Key: {{message}}',
      description:
        'Use a User API Key for tenant data APIs and an optional Root or account-admin key for control APIs.',
      devMode:
        'Development mode is active — identity is automatic and no API key is required.',
      keyGuide: {
        control: {
          primary:
            'Your User API Key already enables the Filesystem and data access. Regular users do not need a control credential.',
          secondary:
            'To switch Accounts or manage users, request a Root Key from the deployment admin or an Admin Key from the current Account admin. The Root Key is stored at server.root_api_key in the server-side ov.conf.',
          title: 'Need to manage Accounts or users?',
        },
        data: {
          primary:
            'The Root/Admin API Key is mainly for management. The Filesystem and tenant data APIs require a User API Key bound to a user identity.',
          secondary:
            'Select or create a user in Users & Permissions, or regenerate its key, then use it as the User API Key.',
          title: 'A User API Key is still required',
        },
        empty: {
          primary:
            'Regular users should request a User API Key from their Account admin.',
          secondary:
            'Deployment admins can find the Root API Key at server.root_api_key in the server-side ov.conf. Add it here, then create or regenerate a User Key in Users & Permissions.',
          title: 'No OpenViking API Key yet?',
        },
        learnMore: 'Learn how to get an API Key',
        trusted: {
          primary:
            "Trusted mode requires a Root API Key, including on localhost. Enter the server's root key in the “Root or Admin API Key” field above.",
          secondary:
            'Request the key from the deployment admin. If the server has no key yet, set a non-empty server.root_api_key in its ov.conf, restart the server, and enter the same value here. No separate User API Key is needed.',
          title: 'This trusted server requires a Root API Key',
        },
      },
      rootHint: 'Lists accounts and users, and mints or rotates keys.',
      title: 'Connection settings',
      unsupportedAuthMode: {
        description:
          'Web Studio does not support the {{mode}} authentication mode. Please use the {{ov}} CLI or Python SDK to interact with this server.',
        primary: 'This server is configured with {{mode}} authentication.',
        title: 'Unsupported authentication mode',
      },
      trustedRootHint:
        'Use server.root_api_key from the server-side ov.conf for both management and data access in trusted mode.',
      trustedUserHint:
        'Trusted mode needs no separate User API Key; Account and User identify whose data to access.',
      userHint: 'Used by the Filesystem and tenant data APIs.',
    },
    connectionPage: {
      description:
        'Configure the OpenViking server connection, control credential, and active data credential.',
      title: 'Connection settings',
    },
    dialogs: {
      addAccount: {
        description:
          'Create a workspace account and its first admin user. The new key will be shown once.',
        title: 'Add account',
      },
      addUser: {
        currentAccountDescription:
          'Create a user in {{accountId}}. The generated key is shown only once.',
        description:
          'Register a user under an existing account. The generated key will be shown once.',
        title: 'Add user',
      },
      changeRole: {
        description:
          'Change the role for {{account}} / {{user}} to {{role}}. The new permissions take effect immediately.',
        title: 'Change user role?',
      },
      deleteAccount: {
        confirmHint: 'The account name must match exactly.',
        confirmLabel: 'Enter {{account}} to confirm',
        description:
          'This permanently deletes {{account}} and removes access to it. This action cannot be undone.',
        title: 'Delete this account?',
      },
      regenerate: {
        description:
          'Regenerate the API key for {{account}} / {{user}}. The current key stops working immediately.',
        title: 'Regenerate API key?',
      },
      removeUser: {
        description:
          'Remove {{user}} from {{account}}? Their API key stops working immediately. This action cannot be undone.',
        title: 'Delete user?',
      },
    },
    empty: {
      adminDescription:
        'Use a root or account admin API key to list users, copy keys, add identities, or regenerate credentials.',
      adminTitle: 'Admin access required',
      usersDescription: 'Create a user to mint the first API key.',
      usersTitle: 'No users in the selected accounts',
    },
    fields: {
      account: 'Account',
      adminUser: 'Admin user',
      adminApiKey: 'Admin API key',
      apiKey: 'API key',
      baseUrl: 'Server URL',
      dataApiKey: 'User API key',
      rootApiKey: 'Root or Admin API Key',
      userApiKey: 'User API Key',
      role: 'Role',
      user: 'User',
    },
    health: {
      admin: 'Admin control',
      data: 'Data access',
      detail: {
        accountAdminAvailable: 'Account admin control available',
        adminModeRequired: 'Admin API requires API-key or trusted mode',
        controlKeyRequired: 'A root or account-admin API key is required',
        dataKeyRequired: 'A user or account-admin API key is required',
        rootAvailable: 'Root admin control available',
        tenantDataAvailable: 'Tenant data access available',
        trustedKeyRequired:
          'A Root API Key is required. Use server.root_api_key from the server-side ov.conf',
        trustedIdentityRequired:
          'Trusted mode data access requires account and user',
      },
      state: {
        checking: 'Checking',
        error: 'Error',
        ok: 'OK',
        skipped: 'Not checked',
      },
    },
    keyResult: {
      description:
        'Copy it now. OpenViking may only show a prefix after you leave this state.',
      dismiss: 'Dismiss',
      title: 'New API key',
    },
    loading: 'Loading identities...',
    userList: {
      search: 'Search all users by username',
      noResults: 'No matching users',
      noResultsDescription: 'Try another username or clear the search.',
      pagination: 'User pagination',
      summary: '{{total}} users · Page {{page}} of {{pageCount}}',
      pageSize: 'Users per page',
      pageSizeValue: '{{count}} per page',
      first: 'First',
      previous: 'Previous',
      next: 'Next',
      last: 'Last',
    },
    management: {
      accountFilter: 'Accounts',
      accessDeniedDescription:
        'User management requires a validated Root or Account Admin API key.',
      accessDeniedTitle: 'User management unavailable',
      currentAccountDescription:
        'Manage users and access credentials in the current account.',
      description:
        'Review users and credentials for selected accounts, then add users or rotate keys from the web UI.',
      memberListDescription:
        '"Switch identity" uses that user for data pages such as Filesystem and Retrieval without changing the active Root/Admin management credential.',
      memberListDescriptionRoot:
        'You can change member roles here. "Switch identity" only changes the user used by data pages such as Filesystem and Retrieval; it does not change the active Root management credential.',
      memberListTitle: 'Workspace members',
      cannotRemoveCurrentIdentity: 'The active identity cannot be deleted.',
      cannotRemoveLastManager:
        'The last workspace administrator cannot be deleted.',
      noUsableKey:
        'This user has no plaintext API key available for data access.',
      openConnection: 'Open connection settings',
      title: 'Users',
    },
    page: {
      adminDescription:
        'Configure the active OpenViking Studio identity and manage accounts, users, and API keys.',
      description:
        'Configure the OpenViking Studio server URL and API key, then view data for the current identity.',
      title: 'Connection & Identity',
    },
    placeholders: {
      account: 'team-account',
      adminApiKey: 'Root or account-admin key',
      apiKey: 'Enter X-API-Key or Bearer token',
      baseUrl: 'http://127.0.0.1:1933',
      devModeApiKey: '[dev mode, no api key required]',
      userApiKey: 'User API key',
      user: 'default',
    },
    roles: {
      admin: 'Admin',
      root: 'Root',
      user: 'User',
    },
    serverMode: {
      api_key: 'API key mode',
      checking: 'Checking...',
      dev: 'Development mode',
      ldap: 'LDAP mode',
      offline: 'Offline',
      oidc: 'OIDC mode',
      trusted: 'Trusted mode',
    },
    stats: {
      accounts: 'Total accounts',
      apiKeys: 'Visible API keys',
      users: 'Users',
    },
    table: {
      account: 'Account',
      actions: 'Actions',
      apiKey: 'API key',
      role: 'Role',
      groups: 'Groups',
      user: 'User',
    },
    toast: {
      accountCreated: 'Account created',
      accountDeletionStarted: '{{account}} disabled. Cleanup task: {{taskId}}',
      accountDeletionRecoveryFailed:
        'Account cleanup was submitted, but the remaining account list could not be loaded: {{error}}',
      connectionSaved: 'Connection saved',
      copyFailed: 'Copy failed',
      copied: 'Copied',
      dataKeySelected: 'Data access identity switched',
      keyRegenerated: 'API key regenerated',
      roleUpdated: "{{user}}'s role changed to {{role}}",
      userCreated: 'User created',
      userRemoved: '{{user}} deleted',
    },
  },
  home: {
    myUsage: 'My usage',
    workspaceUsage: 'Workspace usage',
    personalUsageAccessRequired:
      'The current connection has no verified User identity for personal usage.',
    personalUsageManagementScope:
      'The current user ({{userId}}) is connected with management permissions. The statistics API returns workspace usage for this role, so individual usage is unavailable.',
    viewWorkspaceUsage: 'View workspace statistics',
    contextCommits: {
      description:
        'Groups resource, skill, session message, and session commit writes into 4-hour buckets. Hover a cell for details.',
      empty: 'No context commits in the last year',
      hourRange: '{{start}}-{{end}}',
      legend: {
        high: 'High',
        intense: 'Intense',
        low: 'Low',
        medium: 'Medium',
        more: 'More',
        none: 'Less',
        title: 'Commit intensity',
      },
      operations: {
        addResource: 'Resource writes',
        addSkill: 'Skill writes',
        sessionAddMessage: 'Session messages',
        sessionCommit: 'Session commits',
      },
      stats: {
        activeDays: 'Active days',
        peakDay: 'Peak day',
        recentDay: 'Recent commit',
      },
      title: 'Context Commit Stats',
      yearlyEmpty: 'No context commits',
      yearlyTotal: '{{count}} context commits',
      tooltip: {
        total: 'Total commits',
      },
    },
    contextData: {
      description:
        'Includes files, skills, and user memories to show the current context resource scale.',
      files: 'Files',
      memories: 'Memories',
      skills: 'Skills',
      title: 'Context Data Volume',
    },
    page: {
      description:
        'Aligned with the product overview: menu entries, context data volume, today tokens, today retrievals, agent access, token trend, and context commit stats.',
      eyebrow: 'OpenViking Studio',
      settings: 'Connection & Settings',
      title: 'Overview',
    },
    requestFailed: 'Request failed',
    todayRetrievals: {
      description:
        'Shows successful semantic retrieval calls for find() and search() today. Resets at midnight.',
      find: 'find',
      search: 'search',
      title: 'Retrievals Today',
    },
    todayTokens: {
      description:
        'Shows real-time token consumption today. Resets at midnight.',
      embeddingInput: 'Embedding input tokens',
      title: 'Tokens Today',
      vlmInput: 'VLM input tokens',
      vlmOutput: 'VLM output tokens',
    },
    tokenTrend: {
      description:
        'Shows daily token usage over the last 14 days, including VLM input, VLM output, and embedding input.',
      empty: 'No token usage in the last 14 days',
      title: 'Total Token Consumption',
    },
    usageDisabled:
      'Usage/Audit is not initialized, so live usage stats are unavailable.',
    usageAccessRequired:
      'Connection identity is unresolved. Check the server address, identity, and authentication settings in Connection Settings.',
  },
} as const

export default workspace
