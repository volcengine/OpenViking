import { isOvClientError } from '../../client/errors.js';
import { OV_PATH_BUILDERS, OV_PATHS } from '../../client/paths.js';
import type { OvRequestSpec } from '../../client/types.js';
import type { CommandExecution } from './command-files.js';
import { ConsoleCommandError } from './command-messages.js';
import type { CommandSpec } from './command-specs.js';

const forbiddenStatus = 403;

async function requestPrivacy(
  request: CommandExecution['request'],
  spec: OvRequestSpec,
) {
  try {
    return await request(spec);
  } catch (error) {
    if (isOvClientError(error)) {
      if (
        error.statusCode === forbiddenStatus ||
        ['PERMISSION_DENIED', 'FORBIDDEN'].includes(error.code)
      ) {
        throw new ConsoleCommandError('privacyPermissionDenied', error.message);
      }
      // A native NOT_FOUND can identify a missing target or URI.
      if (
        [
          'UNIMPLEMENTED',
          'NOT_IMPLEMENTED',
          'NOT_SUPPORTED',
          'HTTP_404',
          'HTTP_405',
          'HTTP_501',
        ].includes(error.code) ||
        /\bProxyMethod and ProxyPath are not allowed\b/i.test(error.message)
      ) {
        throw new ConsoleCommandError('privacyUnavailable', error.message);
      }
    }
    throw error;
  }
}

const privacyKey =
  /^(?!\.{1,2}$)(?=.{1,255}$)[A-Za-z0-9_.-]*(?:@[A-Za-z0-9_.-]*)?$/;

export const PRIVACY_COMMAND_SPECS: readonly CommandSpec[] = [
  {
    name: 'privacy fields',
    positional: [
      {
        name: 'category',
        descriptionKey: 'privacy-category',
        pattern: privacyKey,
      },
      {
        name: 'target-key',
        valueKey: 'targetKey',
        descriptionKey: 'privacy-target-key',
        pattern: privacyKey,
      },
    ],
    skeleton: 'status',
    execute: ({ category, targetKey }, request) =>
      requestPrivacy(request, {
        method: 'GET',
        path: OV_PATH_BUILDERS.privacyFields(
          category as string,
          targetKey as string,
        ),
      }),
  },
  {
    name: 'privacy scan',
    flags: [
      {
        name: 'uri',
        kind: 'uri',
        required: true,
        descriptionKey: 'privacy-scan-uri',
      },
      {
        name: 'fix',
        kind: 'boolean',
        defaultValue: false,
        descriptionKey: 'privacy-fix',
      },
      {
        name: 'node-limit',
        valueKey: 'node_limit',
        kind: 'integer',
        min: 1,
        max: 1000,
        descriptionKey: 'privacy-node-limit',
      },
    ],
    skeleton: 'status',
    execute: (body, request) =>
      requestPrivacy(request, {
        method: 'POST',
        path: OV_PATHS.privacyScan,
        body,
      }),
  },
];
