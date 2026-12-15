import type { TrackedTask } from '../../shared/task-tracking/types.js';
import type { Locale } from '../../shared/locale.js';
import type { NotificationType } from '../../shared/primitives/notification/types.js';
import type { ReactNode } from 'react';

/**
 * 任务通知上的一个操作。宿主提供按钮的含义，组件库只负责摆放与点击。
 *
 * One action on a task notice. The host owns what the button means; the library only
 * places it and forwards the click.
 */
export interface ConsoleTaskNoticeAction {
  /** 同一任务内唯一。Unique within one task. */
  id: string;
  label: string;
  /** 主要操作用主色按钮。Primary actions use the filled button. */
  primary?: boolean;
  /** 操作执行后关闭当前通知。Dismiss this notice after running the action. */
  dismissOnClick?: boolean;
}

/**
 * 任务通知的渲染覆盖项。省略时按任务状态使用默认标题、说明和按钮。
 *
 * 宿主可用它替换任意一项；返回 `undefined` 的字段沿用默认值。
 *
 * Per-task overrides for a task notice. Omit to use the defaults derived from the task
 * status; a field resolved to `undefined` keeps the default.
 */
export interface ConsoleTaskNoticeContent {
  /** 通知视觉样式，独立于任务状态。Visual treatment, independent of task status. */
  type?: Exclude<NotificationType, 'normal'>;
  title?: ReactNode;
  /** 说明文字，显示在标题下方。Description shown under the title. */
  description?: ReactNode;
  /** 操作按钮；返回空数组时不显示操作区。Actions; an empty array hides the action area. */
  actions?: readonly ConsoleTaskNoticeAction[];
  /** Whether to show the resource URI in the notice body. Defaults to true. */
  showResourceUri?: boolean;
}

export interface ConsoleTaskNoticeContext {
  /** 当前语言，宿主据此给出与界面一致的文案。 Current locale, so host copy matches the UI. */
  locale: Locale;
  /** 任务快照，含状态、阶段、错误与产物 URI。 Task snapshot with status, stage, error and result URI. */
  task: TrackedTask;
  /** 默认文案，便于宿主在自定义标题里复用。 Default copy, so custom titles can reuse it. */
  defaults: {
    title: string;
    description: string;
    actions: readonly ConsoleTaskNoticeAction[];
  };
}

/**
 * 任务通知定制。`content` 按任务返回覆盖项；`onAction` 接收宿主自己声明的操作。
 *
 * Task notice customization. `content` returns overrides per task; `onAction` receives the
 * actions the host declared.
 */
export interface ConsoleTaskNoticeOptions {
  /** Resolves a display key shared by equivalent task notices. */
  getKey?: (task: TrackedTask) => string;
  /** Return true when the host owns display of this task. */
  delegate?: (task: TrackedTask) => boolean;
  /** Return null to hide this notice while continuing to track its task. */
  content?: (
    context: ConsoleTaskNoticeContext,
  ) => ConsoleTaskNoticeContent | null | undefined;
  onAction?: (actionId: string, task: TrackedTask) => void;
}
