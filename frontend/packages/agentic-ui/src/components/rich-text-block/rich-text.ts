/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export type TagType = "video" | "image" | "audio" | "pdf" | "file";

interface BaseRichTextValue {
  type: string;
  attrs?: Record<string, any>;
  text?: string;
}

export enum ERichTextType {
  TEXT = "text",
  MediaTag = "mediaTagSlot",
  HARD_BREAK = "hardBreak",
  skillTag = "skillTagSlot",
  ModeTag = "modeTagSlot",
  LinkTag = "linkTagSlot",
  Select = "selectSlot",
  Input = "inputSlot",
  LongTextTag = "longTextTagSlot",
}

export interface MediaTagValue extends BaseRichTextValue {
  type: ERichTextType.MediaTag;
  attrs: {
    tagType: TagType;
    src?: string;
    label: string;
    value?: string;
    extra?: Record<string, any>;
  };
}

export interface LinkTagValue extends BaseRichTextValue {
  type: ERichTextType.LinkTag;
  attrs: {
    src?: string;
    /** 命中的 parser key，缺省表示走默认展示 */
    parserKey?: string;
    extra?: Record<string, any>;
  };
  text?: string;
}

export interface LongTextTagValue extends BaseRichTextValue {
  type: ERichTextType.LongTextTag;
  attrs: {
    /** 粘贴的完整文本，作为该 Tag 的实际内容 */
    content: string;
    /** Tag 上展示的摘要文案，缺省时由 content 截取生成 */
    label?: string;
    extra?: Record<string, any>;
  };
  /** 拍平取值时输出完整文本，保证发送内容不丢失 */
  text?: string;
}

export interface ModeTagValue extends BaseRichTextValue {
  type: ERichTextType.ModeTag;
  attrs: {
    label: string;
    value?: string;
    tips?: string;
    extra?: Record<string, any>;
  };
}

export type SkillValue = BaseRichTextValue & {
  type: ERichTextType.skillTag;
  attrs: {
    label: string;
    value: string;
    tips?: string;
    extra?: Record<string, any>;
  };
};

interface TextValue extends BaseRichTextValue {
  type: ERichTextType.TEXT;
  text: string;
}

interface HardBreakValue extends BaseRichTextValue {
  type: ERichTextType.HARD_BREAK;
}

export interface SelectedValue extends BaseRichTextValue {
  type: ERichTextType.Select;
  attrs: {
    options: { label: string; value?: string }[];
    value?: string | string[];
    isMultiple?: boolean;
    title?: string;
    extra?: Record<string, any>;
  };
  text?: string;
}

interface InputValue extends BaseRichTextValue {
  type: ERichTextType.Input;
  attrs: {
    placeholder?: string;
    value?: string;
    extra?: Record<string, any>;
  };
  text?: string;
}

export type RichTextValue =
  | MediaTagValue
  | TextValue
  | HardBreakValue
  | BaseRichTextValue
  | ModeTagValue
  | LinkTagValue
  | SelectedValue
  | InputValue
  | SkillValue
  | LongTextTagValue;
