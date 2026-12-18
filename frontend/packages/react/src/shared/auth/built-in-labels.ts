import { i18next } from '../../i18n/instance.js';
import { localizedCopy } from '../localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  email: i18next.t('auth_email', '邮箱'),
  password: i18next.t('auth_password', '密码'),
  apiKey: i18next.t('auth_api_key', 'API Key'),
  newPassword: i18next.t('auth_new_password', '新密码'),
  confirmation: i18next.t('auth_confirmation', '确认新密码'),
  showPassword: i18next.t('auth_show_password', '显示密码'),
  hidePassword: i18next.t('auth_hide_password', '隐藏密码'),
  required: i18next.t('auth_required', '此项为必填项。'),
  invalidEmail: i18next.t('auth_invalid_email', '请输入有效的邮箱地址。'),
  mismatch: i18next.t('auth_mismatch', '两次输入的密码不一致。'),
  login: i18next.t('auth_login', '登录'),
  send: i18next.t('auth_send', '发送重置邮件'),
  resend: i18next.t('auth_resend', '重新发送邮件'),
  confirm: i18next.t('auth_confirm', '确认并登录'),
  agreementPrefix: i18next.t('auth_agreement_prefix', '我已阅读并同意'),
  agreementTitle: i18next.t('auth_agreement_title', '阅读并同意协议'),
  agreementDescription: i18next.t(
    'auth_agreement_description',
    '请阅读并同意以下协议后继续。',
  ),
  agree: i18next.t('auth_agree', '同意并继续'),
  cancel: i18next.t('auth_cancel', '取消'),
  account: i18next.t('auth_account', '登录账号'),
  acceptInvitation: i18next.t('auth_accept_invitation', '接受邀请'),
}));
