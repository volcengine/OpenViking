/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { type Editor, generateHTML } from "@tiptap/react";
import type { Slice } from "@tiptap/pm/model";
import { isEmpty } from "lodash-es";

import type { RichTextAreaProps } from "./interface";
import {
  ERichTextType,
  type RichTextValue,
} from "../../../rich-text-block/rich-text";
import { strings } from "./utils";
import { listTransformers } from "./extension/ListFormat";

function richTextValueToPlainText(value: RichTextValue[]): string {
  return value
    .map((item) =>
      item.type === ERichTextType.HARD_BREAK ? "\n" : (item.text ?? ""),
    )
    .join("");
}

class RichTextEditor {
  editor?: Editor;
  props?: RichTextAreaProps;
  isComposition?: boolean = false;
  transformerJson2Value: RichTextAreaProps["transformerJson2Value"] = {
    doc: (obj, traverse, output) => {
      obj.content?.forEach((item: any, index: number) => {
        // 段落之间的换行属于块级边界，content 里没有 hardBreak 节点，
        // 拍平时需要手动在相邻段落间补一个换行（N 个段落 => N-1 个换行），
        // 从而避免尾部多余换行，空段落也只作为空行参与分隔而不额外产出换行。
        if (index > 0) {
          output.push({ type: ERichTextType.HARD_BREAK });
        }
        traverse(item);
      });
    },
    paragraph: (obj, traverse) => {
      obj.content?.forEach((item: any) => {
        traverse(item);
      });
    },
    // 列表节点（bulletList / orderedList）的拍平逻辑收敛在 ListFormat 扩展内
    ...listTransformers,
    [ERichTextType.TEXT]: (obj) => {
      const { text } = obj;

      return {
        type: ERichTextType.TEXT,
        text: text === strings.ZERO_WIDTH_CHAR ? "" : text,
      };
    },
    [ERichTextType.MediaTag]: (obj) => {
      const { attrs } = obj;
      return {
        type: ERichTextType.MediaTag,
        attrs,
      };
    },
    [ERichTextType.HARD_BREAK]: () => ({
      type: ERichTextType.HARD_BREAK,
    }),
    [ERichTextType.ModeTag]: (obj) => ({
      type: ERichTextType.ModeTag,
      attrs: obj.attrs,
    }),
    [ERichTextType.skillTag]: (obj) => ({
      type: ERichTextType.skillTag,
      attrs: obj.attrs,
    }),
    [ERichTextType.LinkTag]: (obj) => ({
      type: ERichTextType.LinkTag,
      attrs: obj.attrs,
      text: obj.attrs?.src ?? "",
    }),
    [ERichTextType.LongTextTag]: (obj) => ({
      type: ERichTextType.LongTextTag,
      attrs: obj.attrs,
      // 拍平取值时还原完整文本，保证发送内容不丢失
      text: obj.attrs?.content ?? "",
    }),
    [ERichTextType.Select]: (obj) => ({
      type: ERichTextType.Select,
      attrs: obj.attrs,
    }),
    [ERichTextType.Input]: (obj) => ({
      type: ERichTextType.Input,
      attrs: obj.attrs,
    }),
    mention: (obj) => ({
      type: ERichTextType.TEXT,
      text: `${obj.attrs?.mentionSuggestionChar ?? "@"}${
        obj.attrs?.label ?? obj.attrs?.id ?? ""
      }`,
    }),
  };
  constructor(editor?: Editor) {
    if (editor !== undefined) {
      this.editor = editor;
    }
  }
  compositionStart() {
    this.isComposition = true;
  }
  compositionEnd() {
    this.isComposition = false;
  }

  setProps(props: RichTextAreaProps) {
    this.props = props;
  }

  getProps() {
    return this.props;
  }

  getEditor() {
    return this.editor;
  }

  getValue(): RichTextValue[] {
    const jsonResult = this.editor?.getJSON();
    const value = this.getValueFromJson(jsonResult);
    return value ?? [];
  }

  getValueFromJson(jsonResult?: any) {
    const output: RichTextValue[] = [];
    const { transformerJson2Value: customTransformerJson2Value = {} } =
      this.props || {};
    const traverse = (obj: any) => {
      if (!obj) {
        return;
      }
      const { type } = obj;
      if (!type) {
        return;
      }
      const transformFn =
        customTransformerJson2Value[type] ?? this.transformerJson2Value?.[type];

      const result = transformFn?.(obj, traverse, output);

      if (result) {
        if (result.type === "text") {
          const lastItem = output[output.length - 1];
          // 合并text节点
          if (lastItem && lastItem.type === "text" && lastItem.text) {
            lastItem.text += result.text;
          } else if (typeof result.text === "string") {
            // 删除零宽text节点
            if (result.text.length) output.push(result);
          } else {
            output.push(result);
          }
        } else {
          output.push(result);
        }
      }
    };
    traverse(jsonResult);
    return output;
  }

  /**
   * 复制时纯文本剪贴板复用 getValue 的拍平逻辑，保证「复制文本 === 发送值」：
   * 列表输出 Markdown marker（- / 1.），段落边界与 hardBreak 统一折叠为单个
   * 换行（而非 ProseMirror 默认的段间 \n\n）。HTML 剪贴板仍由 ProseMirror
   * 原生输出 ul / ol / li 等语义化结构，粘贴到富文本目标时保留格式。
   */
  serializeClipboardText(slice: Slice): string {
    const json = slice.content.toJSON() as unknown;
    if (!json) {
      return "";
    }
    // slice 顶层是一组块节点，包一层 doc 复用同一套 transformer
    const value = this.getValueFromJson({ type: "doc", content: json });
    return richTextValueToPlainText(value);
  }

  setValue(value: string | RichTextValue[]) {
    const content = this.parseValue2Content(value);
    this.editor?.commands.setContent(content);
  }
  parseValue2Content(value?: string | RichTextValue[]) {
    if (!value) {
      return "";
    }

    const content =
      typeof value === "string"
        ? value
        : this.parseRichTextValue2Content(value);
    return content;
  }

  parseRichTextValue2Content(value?: RichTextValue[]) {
    try {
      const allExtension = this.editor?.extensionManager.extensions;
      if (isEmpty(value) || !value || !allExtension) {
        return "";
      }

      const content = generateHTML(
        {
          type: "paragraph",
          content: value,
        },
        allExtension,
      );
      return content;
    } catch (error) {
      console.error("parseRichTextValue2Content error", error);
      return [];
    }
  }
}

export default RichTextEditor;
