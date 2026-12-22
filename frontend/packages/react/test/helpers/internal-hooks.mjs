import './browser-env.mjs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import {
  Button,
  Input,
  Modal,
  Notification,
  Message,
} from '@arco-design/web-react';

export { Button, Input, Modal };
export const TextArea = Input.TextArea;
export const useNotification = Notification.useNotification;
export const useToast = Message.useMessage;

const output = process.env.OV_UI_TEST_HOOKS;
if (!output) throw new Error('Run private Hook tests with npm test.');
const browser = await import(pathToFileURL(join(output, 'file-browser.js')));
const consoleModule = await import(pathToFileURL(join(output, 'console.js')));
export const useFileBrowser = browser.useFileBrowser;
export const useConsole = consoleModule.useConsole;
const provider = await import(pathToFileURL(join(output, 'provider.js')));
export const OpenVikingProvider = provider.OpenVikingProvider;
export const { initI18n, getI18n } = await import(
  pathToFileURL(join(output, 'ui-i18n.js'))
);
export const { WikiDashboard } = await import(
  pathToFileURL(join(output, 'wiki-view.js'))
);
export const { VikingBotSessionActions } = await import(
  pathToFileURL(join(output, 'session-actions.js'))
);
const wiki = await import(pathToFileURL(join(output, 'wiki-pane.js')));
export const WikiDashboardPane = wiki.WikiDashboardPane;
const conflicts = await import(
  pathToFileURL(join(output, 'wiki-conflicts.js'))
);
export const parseWikiFileConflicts = conflicts.parseWikiFileConflicts;
export const locateWikiConflict = conflicts.locateWikiConflict;
export const { ExperienceDashboard } = await import(
  pathToFileURL(join(output, 'experience-view.js'))
);
export const { ExperienceDashboardContent } = await import(
  pathToFileURL(join(output, 'experience-content.js'))
);
const experience = await import(
  pathToFileURL(join(output, 'experience-pane.js'))
);
export const ExperienceDashboardPane = experience.ExperienceDashboardPane;

const entries = await import(pathToFileURL(join(output, 'browser-entries.js')));
export const FileBrowserActionBar = entries.FileBrowserActionBar;

export const { groupByActivity } = await import(
  pathToFileURL(join(output, 'bot-message-groups.js'))
);
export const { ContextPicker } = await import(
  pathToFileURL(join(output, 'private-picker.js'))
);
