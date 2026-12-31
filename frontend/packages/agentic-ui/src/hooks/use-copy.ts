/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useRef, useState } from "react";

const copyWithSelection = (text: string) => {
  const activeElement = document.activeElement;
  const selection = document.getSelection();
  const ranges = Array.from(
    { length: selection?.rangeCount ?? 0 },
    (_, index) => selection!.getRangeAt(index).cloneRange(),
  );
  const input = document.createElement("textarea");
  input.value = text;
  input.readOnly = true;
  input.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.appendChild(input);
  try {
    input.focus({ preventScroll: true });
    input.select();
    if (!document.execCommand("copy")) throw new Error("Copy command failed");
  } finally {
    input.remove();
    if (activeElement instanceof HTMLElement) {
      activeElement.focus({ preventScroll: true });
    }
    selection?.removeAllRanges();
    for (const range of ranges) selection?.addRange(range);
  }
};

const useCopy = (delay = 1000) => {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  const copy = async (text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        copyWithSelection(text);
      }
      if (!mounted.current) return true;
      clearTimeout(timer.current);
      setFailed(false);
      setCopied(true);
      timer.current = setTimeout(() => {
        setCopied(false);
        timer.current = undefined;
      }, delay);
      return true;
    } catch (err) {
      if (mounted.current) {
        clearTimeout(timer.current);
        timer.current = undefined;
        setCopied(false);
        setFailed(true);
      }
      console.error("无法复制 : ", err);
      return false;
    }
  };
  return { copied, failed, copy };
};

export default useCopy;
