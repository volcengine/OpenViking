export function measureNoticeCards(list: HTMLElement) {
  return Array.from(
    list.querySelectorAll<HTMLElement>(
      '.ov-workbench-task-notice-stack__layer',
    ),
  ).map((layer) => {
    const card = layer.querySelector<HTMLElement>('.ov-notification');
    if (!card) {
      return 0;
    }
    const footer = card.querySelector<HTMLElement>('.ov-notification__footer');
    if (!footer) {
      return card.offsetHeight;
    }
    const cardStyle = window.getComputedStyle(card);
    const footerStyle = window.getComputedStyle(footer);
    // Remove the current footer contribution, then restore the expanded bottom padding.
    // This also measures correctly while the footer is partway through its transition.
    return Math.max(
      0,
      card.offsetHeight -
        footer.offsetHeight -
        (parseFloat(footerStyle.marginTop) || 0) -
        (parseFloat(cardStyle.rowGap) || 0) +
        16 -
        (parseFloat(cardStyle.paddingBottom) || 0),
    );
  });
}
