export const notificationError = () =>
  document.querySelector('.ov-notification--error');

export const notificationContent = () =>
  notificationError()?.querySelector('.ov-notification__content');

export const toastContent = () =>
  document.querySelector('.arco-message-content');
