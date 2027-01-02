import { effortLabel, language, t } from './i18n.js';

export function routerFeedback(command, requested, result) {
  // Older daemons return only the original Chinese diagnostic.
  if (!result.code && language === 'zh' && result.message) return result.message;
  if (!result.ok) {
    const reasons = {
      stale: t("设置已在别处变更。请核对最新设置后重试。"),
      runtime_unavailable: t("这个 Runtime 当前无法启动。"),
      model_invalid: t("模型名称无效。"),
      model_runtime_mismatch: t("请选择当前 Runtime 的模型。"),
      model_ambiguous: t("模型名称匹配多个选项，请选择完整名称。"),
      model_unknown: t("模型不在当前目录中，请刷新后重试。"),
      capabilities_unavailable: t("暂时无法确认模型支持的推理档位，请稍后重试。"),
      effort_unsupported: t("当前 Runtime 或模型不支持配置推理档位。"),
      effort_invalid: t("请选择当前模型支持的推理档位。"),
    };
    return reasons[result.code] ?? (result.details?.reason
      ? t("未能应用设置：{0}", result.details.reason) : t("未能应用设置。请检查实例日志后重试。"));
  }
  const value = result.settings?.[command] || requested;
  const messages = {
    runtime: () => t("当前 Runtime：{0}。", value),
    model: () => t("当前模型：{0}。", value),
    effort: () => t("当前推理档位：{0}。", effortLabel(value)),
  };
  const lines = [messages[command]()];
  if (result.code === 'unchanged') lines.push(t("设置未变，会话已保留。"));
  else if (command === 'runtime') lines.push(t("将尝试从 OpenViking 接续会话历史。"));
  else lines.push(t("从下一条消息起生效，会话上下文保留。"));
  if (result.details?.resumedInputs) lines.push(t("已接续 {0} 条被打断的消息。", result.details.resumedInputs));
  if (result.details?.modelReset) lines.push(t("原模型不可用，已恢复默认模型。"));
  if (result.details?.effortAdjusted) lines.push(result.settings.effort
    ? t("推理档位已调整为 {0}。", effortLabel(result.settings.effort)) : t("已清除额外的推理档位配置。"));
  return lines.join(' ');
}
