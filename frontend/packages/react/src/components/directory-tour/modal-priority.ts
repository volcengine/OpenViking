const modalSelector =
  '[role="dialog"][aria-modal="true"], dialog[open], .arco-modal, .arco-drawer';

/** Include exiting dialogs until their mask and focus lock have been removed. */
export function hasBlockingModal(document: Document): boolean {
  return [...document.querySelectorAll<HTMLElement>(modalSelector)].some(
    (modal) => {
      for (
        let node: HTMLElement | null = modal;
        node;
        node = node.parentElement
      ) {
        const style = document.defaultView?.getComputedStyle(node);
        if (
          node.hidden ||
          style?.display === 'none' ||
          style?.visibility === 'hidden' ||
          style?.visibility === 'collapse'
        )
          return false;
      }
      const rect = modal.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    },
  );
}
