import type {
  VikingBotInteractionDirectoryPicker,
  VikingBotInteractionTargetRequest,
  VikingBotInteractionDirectoryLabels,
} from './directory-picker-types.js';
export type {
  VikingBotInteractionDirectoryPicker,
  VikingBotInteractionDirectoryPermission,
  VikingBotInteractionDirectoryInfo,
  VikingBotInteractionDirectoryOperations,
  VikingBotInteractionTargetRequest,
} from './directory-picker-types.js';
import type { ErrorFallback } from '../../../shared/error-boundary/types.js';
import type { ReactNode } from 'react';
import type { VikingBotInteractionFields } from './field-types.js';

/** 宿主接管自定义答案时的上下文。Host-controlled custom selection. */
export interface VikingBotInteractionCustomInputContext {
  value: string;
  select: (value: string) => void;
}

/** 可选项。An option offered by a question. */
export interface VikingBotInteractionOption {
  /** 选项值。Option value. */
  value: string;
  /** 选项主文案。Primary label. */
  label: ReactNode;
  /** 选项下方的说明。Description shown under the label. */
  description?: ReactNode;
  /** 选项后附加的等宽片段，例如命令。Monospace snippet after the label. */
  code?: string;
  /** 选项行尾的操作，例如打开详情；不随点击整行触发的选中。An action at the end of the row, such as opening details; it does not select the option. */
  action?: ReactNode;
}

/** 定时值。A schedule value. */
export type VikingBotScheduleValue =
  | {
      /** 不启用。Disabled. */
      mode: 'none';
    }
  | {
      /** 每天。Daily. */
      mode: 'daily';
      /** 时间，`HH:mm`。Time as `HH:mm`. */
      time: string;
    }
  | {
      /** 每周。Weekly. */
      mode: 'weekly';
      /** 时间，`HH:mm`。Time as `HH:mm`. */
      time: string;
      /** 星期，1 为周一。Weekday, 1 is Monday. */
      weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7;
    };

/** 修复候选。A repair candidate. */
export interface VikingBotRepairOption {
  /** 候选标识。Candidate key. */
  id: string;
  /** 候选文案。Candidate label. */
  label: string;
  /** 来源说明。Source description. */
  description?: string;
}

/** 自定义问题的渲染上下文。Render context for a custom question. */
export interface VikingBotInteractionContentSlotProps {
  /** Call when a custom input changes to dismiss its submission error. */
  clearError: () => void;
  /** 是否禁用提交。Whether submission is disabled. */
  disabled?: boolean;
  /** 是否正在提交。Whether a submission is in flight. */
  submitting?: boolean;
  /** 上报答案；由宿主转成它自己的协议。Reports an answer; the host adapts it. */
  submit: (value: unknown) => void | Promise<void>;
  /** 放弃本次交互。Abandons this interaction. */
  cancel: () => void;
  /** 分步模式下返回上一步。Go back in a sequence. */
  previous?: () => void;
}

/**
 * 一次待确认交互，内置单选、文本、定时、修复和输出目录表单。
 * A pending interaction with choice, text, schedule, repair and target forms.
 */
export type VikingBotInteractionSingleRequest =
  | VikingBotInteractionTargetRequest
  | {
      /** 单选。Single choice. */
      kind: 'choice';
      /** 问题文案。Question copy. */
      question?: ReactNode;
      /** 选项。Options. */
      options: readonly VikingBotInteractionOption[];
      /** Initially selected option value, if present among the options. */
      defaultValue?: string;
      /** 自定义答案；提供目录数据时打开选择弹窗，否则使用内联输入。
       * Custom answer; directory data enables a picker, otherwise uses inline input. */
      customOption?:
        | true
        | {
            placeholder?: string;
            /** 外部选择弹窗的受控展示状态。Host picker visibility. */
            open?: boolean;
            /** 宿主打开自己的选择界面，确认后调用 select。 */
            onOpen?: (context: VikingBotInteractionCustomInputContext) => void;
            directoryPicker?: VikingBotInteractionDirectoryPicker;
          };
    }
  | {
      /** 文本输入。Free text. */
      kind: 'text';
      /** 问题文案。Question copy. */
      question?: ReactNode;
      /** 初始值。Initial value. */
      defaultValue?: string;
      /** 补充说明。Extra description. */
      description?: ReactNode;
      /** 是否多行。Whether the input is multiline. */
      multiline?: boolean;
      /** 是否必填，默认 true。Required by default; false allows an empty answer. */
      required?: boolean;
    }
  | {
      /** 定时。Schedule. */
      kind: 'schedule';
      /** 问题文案。Question copy. */
      question?: ReactNode;
      /** 时区。Time zone. */
      timezone?: string;
      /** 初始值。Initial value. */
      defaultValue: VikingBotScheduleValue;
    }
  | {
      /** 从候选修复项中选择。Pick one repair candidate. */
      kind: 'repair';
      /** 问题文案。Question copy. */
      question?: ReactNode;
      /** 候选。Candidates. */
      options: readonly VikingBotRepairOption[];
      /** 初始选中的候选标识。Initially selected candidate key. */
      defaultValue?: string;
    }
  | {
      /** 由宿主渲染。Rendered by the host. */
      kind: 'custom';
      /** 问题文案。Question copy. */
      question?: ReactNode;
      /** 渲染函数。Renderer. */
      slots: {
        content: import('react').ComponentType<VikingBotInteractionContentSlotProps>;
      };
    };

/** 单题或由组件管理的分步问题。A question or a built-in sequence. */
export type VikingBotInteractionRequest =
  | (VikingBotInteractionSingleRequest & {
      /** Host-managed progress for a single card, with a zero-based index. */
      step?: { index: number; total: number; onPrevious?: () => void };
    })
  | {
      kind: 'steps';
      step?: never;
      /** 按顺序展示的问题。Questions in display order. */
      steps: readonly [
        VikingBotInteractionSingleRequest,
        ...VikingBotInteractionSingleRequest[],
      ];
    };

/** 交互答案。An interaction answer. */
export type VikingBotInteractionSingleAnswer =
  | { kind: 'target'; value: string }
  | { kind: 'choice'; value: string }
  | { kind: 'text'; value: string }
  | { kind: 'schedule'; value: VikingBotScheduleValue }
  | { kind: 'repair'; value: string }
  | { kind: 'custom'; value: unknown };

/** 分步答案按问题顺序返回。Sequence answers follow question order. */
export type VikingBotInteractionAnswer =
  | VikingBotInteractionSingleAnswer
  | { kind: 'steps'; value: readonly VikingBotInteractionSingleAnswer[] };

/**
 * 交互区文案。组件内置中英文文案，宿主可按需覆盖。
 * Copy of the interaction area. The component ships Chinese and English defaults; a host
 * overrides any field it needs.
 */
export interface VikingBotInteractionLabels extends VikingBotInteractionDirectoryLabels {
  /** 文本答案的无障碍名称。Accessible name of a text answer. */
  answer?: string;
  /** 区域标题，缺省为「待确认」。Area title, "Needs your input" by default. */
  title?: string;
  /** 提交按钮。Submit button. */
  submit?: string;
  /** 下一步。Next step. */
  next?: string;
  /** 上一步。Previous step. */
  previous?: string;
  /** 取消按钮。Cancel button. */
  cancel?: string;
  /** 「其他」输入项文案。Label of the "other" input. */
  other?: string;
  /** 提交失败的通知标题。Title of the submission failure notification. */
  submitFailed?: string;
  /** 步骤进度，接收当前序号与总数。Step progress, given index and total. */
  progress?: (index: number, total: number) => string;
  /** 不启用定时的选项文案。Label of the "no schedule" option. */
  scheduleNone?: string;
  /** 目录选择弹窗标题。Directory picker title. */
  directoryPickerTitle?: string;
  /** 确认选中目录。Confirm the selected directory. */
  directoryPickerConfirm?: string;
  /** 未选择目录时的提示。Hint before a directory is selected. */
  directoryPickerHint?: string;
  /** 更新频次。Update frequency. */
  scheduleFrequency?: string;
  /** 小时列表。Hour list. */
  scheduleHour?: string;
  /** 分钟列表。Minute list. */
  scheduleMinute?: string;
  /** 必选字段提示。Required-field message. */
  required?: string;
  /** 时间格式错误。Invalid HH:mm time. */
  timeInvalid?: string;
  /** 星期必选提示。Required weekday. */
  weekdayRequired?: string;
  /** 每天的选项文案。Label of the daily option. */
  scheduleDaily?: string;
  /** 每周的选项文案。Label of the weekly option. */
  scheduleWeekly?: string;
  /** 时间输入的无障碍名称。Accessible name of the time input. */
  scheduleTime?: string;
  /** 星期选择的无障碍名称。Accessible name of the weekday select. */
  scheduleWeekday?: string;
  /** 星期名称，按周一至周日排列。Weekday names, Monday first. */
  weekdays?: readonly string[];
}

/**
 * 待确认交互区。宿主从自己的流里算出问题，这里只负责表单与状态；
 * 答案通过 `onSubmit` 上报，宿主决定怎么发回去。
 * The pending-interaction area. The host derives the question from its own
 * stream; this renders the form and its state, and reports the answer.
 */
export interface InteractionViewProps {
  /**
   * 问题的稳定身份；变化时重置表单状态。省略时按 `request.kind` 与序号判定。
   * Stable identity of the question; changes reset the form state. Defaults to
   * the request kind plus the step index.
   */
  requestKey?: string;
  /** 当前问题。The current question. */
  request: VikingBotInteractionRequest;
  /** 步骤总数。Total number of steps. */
  total?: number;
  /** 当前步骤序号，从 0 开始。Current step index, starting at 0. */
  index?: number;
  /** 是否禁用。Whether the form is disabled. */
  disabled?: boolean;
  /** 是否正在提交。Whether a submission is in flight. */
  submitting?: boolean;
  /** 提交失败的原因。Why the last submission failed. */
  error?: ReactNode;
  /** Field labels, validators and control renderers. */
  fields?: VikingBotInteractionFields;
  /** 渲染异常时的替代内容，省略时继承外层或使用内置展示。Render-failure content; inherits or uses the default when omitted. */
  slots?: { errorFallback?: ErrorFallback };
  /** 可替换文案，未提供的项使用当前 locale 的内置文案。Replaceable copy; omitted fields follow locale. */
  labels?: VikingBotInteractionLabels;
  /** 缺少回调时不能提交最终答案。异步操作返回 Promise，失败可重试。Return a promise for async submission. */
  onSubmit?: (answer: VikingBotInteractionAnswer) => void | Promise<void>;
  /** 放弃本次交互。Abandons this interaction. */
  onCancel?: () => void;
  /** 返回上一张卡片；省略时隐藏「上一步」按钮。Returns to the previous card; omitted hides the button. */
  onPrevious?: () => void;
  /** 附加到根元素的类名。Class name applied to the root element. */
  className?: string;
}

/**
 * Use request.step for a host-managed card. A built-in sequence owns its progress.
 * Keep requestKey stable while editing and change it when replacing the question.
 */
export type VikingBotInteractionProps = Omit<
  InteractionViewProps,
  'index' | 'total' | 'onPrevious'
>;
