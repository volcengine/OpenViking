/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  forwardRef,
  useImperativeHandle,
  useMemo,
  useRef,
  useCallback,
  useEffect,
  useState,
  type ForwardedRef,
} from "react";

import {
  EditorContent,
  useEditor,
  type Editor,
  type Extensions,
} from "@tiptap/react";
import type { EditorProps, EditorView } from "@tiptap/pm/view";
import Document from "@tiptap/extension-document";
import Text from "@tiptap/extension-text";
import { UndoRedo, Placeholder } from "@tiptap/extensions";
import Paragraph from "@tiptap/extension-paragraph";
import HardBreak from "@tiptap/extension-hard-break";
import Dropcursor from "@tiptap/extension-dropcursor";
import { EditorState } from "@tiptap/pm/state";
import cn from "clsx";

import MediaTagSlot from "./extension/MediaTagSlot";
import { genLinkTagSlot } from "./extension/LinkTagSlot";
import { genMentionSlot } from "./extension/MentionSlot";
import { genLongTextTagSlot } from "./extension/LongTextTagSlot";
import RichTextEditor from "./editor";
import type { RichTextAreaInstance, RichTextAreaProps } from "./interface";
import {
  ERichTextType,
  type RichTextValue,
  type ModeTagValue,
} from "../../../rich-text-block/rich-text";
import { getDraggableElement, pluginKey } from "./const";
import {
  findTypeRichTextValue,
  handleCompositionEndLogic,
  handleTextInputLogic,
  strings,
} from "./utils";
import { getMaxLengthExtension } from "./extension/MaxLengthExtension";

import ModeTagSlot from "./extension/ModeTagSlot";
import SkillSlot from "./extension/SkillSlot";
import SelectSlot from "./extension/SelectSlot";
import InputSlot from "./extension/InputSlot";
import ModePlaceholder from "./extension/ModePlaceholder";
import { getNodeClassDecorations } from "./extension/node-class-names";
import { CommonExtension } from "./extension/CommonExtension";
import { genCommandPanelSlot } from "./extension/CommandPanelSlot";
import {
  createListFormatExtensions,
  handleListBackspace,
  handleListShiftEnter,
} from "./extension/ListFormat";
import useStyle from "./hook/useStyle";
import type { Slice } from "@tiptap/pm/model";

const RichTextArea = (
  props: RichTextAreaProps,
  ref: ForwardedRef<RichTextAreaInstance>,
) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");
  const configRef = useRef(agenticConfig);
  configRef.current = agenticConfig;
  const [isDragging, setIsDragging] = useState(false);
  const dragFrameRef = useRef<number | undefined>(undefined);

  const cancelDragFrame = useCallback(() => {
    if (dragFrameRef.current !== undefined) {
      cancelAnimationFrame(dragFrameRef.current);
      dragFrameRef.current = undefined;
    }
  }, []);
  useEffect(() => cancelDragFrame, [cancelDragFrame]);

  const {
    extensions,
    className,
    defaultValue,
    onChange,
    handleSend,
    style,
    onRemoveModeTag,
    minRows = 2,
    maxRows = 5,
    lineHeight,
    onPaste,
    onPasteFile,
    immediatelyRender = false,
    disabled,
  } = props;

  const richTextEditorRef = useRef<RichTextEditor>(new RichTextEditor());
  richTextEditorRef.current?.setProps(props);
  const valueRef = useRef<RichTextValue[]>([]);
  const { mergedStyle } = useStyle({ lineHeight, minRows, maxRows, style });

  const handleCompositionStart = useCallback(() => {
    richTextEditorRef.current?.compositionStart();
  }, []);

  const handleCompositionEnd = useCallback((view: EditorView) => {
    richTextEditorRef.current?.compositionEnd();
    handleCompositionEndLogic(view);
  }, []);
  function handleKeyDown(view: EditorView, event: KeyboardEvent) {
    if (event.isComposing) {
      return false;
    }
    const mentionState = pluginKey.mentionSuggestionPluginKey.getState(
      view.state,
    );
    const slashCommandState =
      pluginKey.slashCommandSuggestionPluginKey.getState(view.state);
    const commandPanelState =
      pluginKey.commandPanelSuggestionPluginKey.getState(view.state);
    if (
      slashCommandState?.active ||
      mentionState?.active ||
      commandPanelState?.active
    ) {
      return false;
    }

    const editor = richTextEditorRef.current?.getEditor();

    // 列表项首按 Backspace：让当前项脱离列表变回普通段落，覆盖官方默认的
    // joinItemBackward（合并到上一项）；非项首时放行，走正常删字符逻辑。
    if (
      event.key === "Backspace" &&
      editor &&
      handleListBackspace(view, editor)
    ) {
      return true;
    }

    if (event.key === strings.SEND_HOTKEY.ENTER) {
      if (event.shiftKey) {
        // 列表内 Shift+Enter 新增/退出列表项；列表外新起一个段落（而非软换行），
        // 使新行成为独立文本块，让官方列表 inputRule 在新行行首生效——支持
        // 「上一行是文本、换行后输入 - / 1. 」直接转列表。
        if (!editor || !handleListShiftEnter(view, editor)) {
          editor?.commands.splitBlock();
        }
        return true;
      }
      // 回车发送，列表内外一致，与 Codex 保持一致。
      handleSend?.(event);
      return true;
    }
    return false;
  }

  const handleTextInput = useCallback(
    (view: EditorView, from: number, to: number, text: string) => {
      if (richTextEditorRef.current?.isComposition) {
        return false;
      }
      return handleTextInputLogic(view, from, to, text);
    },
    [],
  );
  const editorProps: EditorProps<any> = {
    attributes: {
      class: cn(isDragging && `${prefixCls}-richTextArea-dragging`),
    },
    decorations: ({ doc }) =>
      getNodeClassDecorations(doc, `${prefixCls}-richTextArea`),
    handleKeyDown,
    // 复制统一走 getValue 拍平逻辑：列表输出 Markdown marker，段落/软换行
    // 折叠为单个换行，保证「复制文本 === 发送值」。HTML 剪贴板仍由
    // ProseMirror 原生输出 ul / ol / li 等语义化结构。
    clipboardTextSerializer: (slice: Slice) =>
      richTextEditorRef.current?.serializeClipboardText(slice) ?? "",
    // handleDrop(view, event, slice, moved) {
    //   console.log('jj-drap', event, view);
    //   }
    // },
    handleTextInput,

    handleDOMEvents: {
      dragstart: (_view, event) => {
        const el = event.target && getDraggableElement(event.target);
        if (el) {
          event.dataTransfer?.setDragImage(el, 0, 0);
          cancelDragFrame();
          dragFrameRef.current = requestAnimationFrame(() => {
            dragFrameRef.current = undefined;
            setIsDragging(true);
          });
        }
        return false;
      },
      dragend: () => {
        cancelDragFrame();
        setIsDragging(false);
        clearSelectRange();
        return false;
      },
      drop: () => {
        cancelDragFrame();
        setIsDragging(false);
        clearSelectRange();
        return false;
      },
      compositionstart: handleCompositionStart,
      compositionend: handleCompositionEnd,
    },
  };

  function onUpdate({ editor }: { editor: Editor }) {
    const value = richTextEditorRef.current?.getValue() ?? [];
    onChange?.(value);
    const lastHasModeTag = findTypeRichTextValue(
      valueRef.current,
      ERichTextType.ModeTag,
    );
    if (
      lastHasModeTag &&
      !findTypeRichTextValue(value, ERichTextType.ModeTag)
    ) {
      onRemoveModeTag?.(lastHasModeTag as ModeTagValue, editor);
    }
    if (value !== valueRef.current) {
      valueRef.current = value;
    }
  }

  const allExtensions = useMemo(
    () => [
      Document,
      Paragraph,
      Text,
      UndoRedo,
      HardBreak,
      Dropcursor,
      ...createListFormatExtensions(),
      MediaTagSlot,
      ModeTagSlot,
      SkillSlot,
      SelectSlot,
      InputSlot,
      genMentionSlot(richTextEditorRef, () =>
        configRef.current.getPopupContainer(),
      ),
      genCommandPanelSlot(richTextEditorRef, () =>
        configRef.current.getPopupContainer(),
      ),
      genLinkTagSlot(richTextEditorRef),
      genLongTextTagSlot(richTextEditorRef),
      getMaxLengthExtension(richTextEditorRef),
      Placeholder.configure({
        showOnlyWhenEditable: false,
        placeholder: () => {
          const { placeholder } = richTextEditorRef.current?.getProps() ?? {};
          return placeholder ?? "";
        },
      }),
      ModePlaceholder.configure({
        getClassName: () =>
          configRef.current.getPrefixCls("sender-richTextArea-placeholder"),
        placeholder: () => {
          const { placeholder } = richTextEditorRef.current?.getProps() ?? {};
          return placeholder ?? "";
        },
      }),
      CommonExtension(),
      ...(extensions ?? []),
    ],
    [extensions],
  );

  function handlePaste(e: ClipboardEvent, slice: Slice) {
    const files = Array.from(e.clipboardData?.files ?? []);
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (!text && files.length && onPasteFile) {
      onPasteFile(files, slice);
      e.preventDefault();
    }
    onPaste?.(e, slice);
  }

  const editor = useEditor({
    extensions: allExtensions as Extensions,
    editorProps,
    immediatelyRender,
    editable: !disabled,
    onCreate: ({ editor }) => {
      richTextEditorRef.current = new RichTextEditor(editor);
      richTextEditorRef.current?.setProps(props);
      editor.commands.setContent(
        richTextEditorRef.current?.parseValue2Content(defaultValue),
      );
    },
    onUpdate,
    onPaste: handlePaste,
  });
  function clearUndoStack() {
    const { schema, doc, selection, storedMarks } = editor.state;

    editor.view.updateState(
      EditorState.create({
        schema,
        doc,
        selection,
        storedMarks,
        plugins: editor.extensionManager.plugins, // 关键：重新生成插件 => history 状态清空
      }),
    );
  }

  function clearSelectRange() {
    editor.commands.blur();
  }

  useEffect(() => {
    if (!editor) {
      return;
    }
    if (editor.isEditable === !disabled) {
      return;
    }
    editor.setEditable(!disabled);
  }, [editor, disabled]);
  useImperativeHandle(ref, () => ({
    getValue: () => richTextEditorRef.current?.getValue() ?? [],
    setValue: (value: React.SetStateAction<RichTextValue[]>) => {
      if (typeof value === "function") {
        richTextEditorRef.current?.setValue(
          value(richTextEditorRef.current?.getValue() ?? []),
        );
      } else {
        richTextEditorRef.current?.setValue(value);
      }
    },
    getEditor: () => editor,
    clearStack: clearUndoStack,
  }));

  if (!editor) {
    return null;
  }

  return (
    <EditorContent
      editor={editor}
      className={cn(`${prefixCls}-richTextArea`, className)}
      style={mergedStyle}
    />
  );
};

const forwardedRefTextArea = forwardRef(RichTextArea);

export default forwardedRefTextArea;
