import { t } from './i18n.js';
import { createChannelForm, permissionsLine, renderAuthRequiredCard } from './channel-form.js';

// Standalone "Add channel" form page (#/channels/new).

const SETTLE_POLL_MS = 1200;

export function createChannelAddPage({
  h,
  api,
  show,
  pageHead,
  errorText,
  instanceName,
  createSelect,
  channelLogo,
  onInstancesChanged,
}) {
  let activeForm = null;
  let settleTimer = null;
  let alive = false;
  let headerSlot = null;
  let redrawCurrent = null;

  function cleanup() {
    alive = false;
    activeForm?.destroy?.();
    activeForm = null;
    headerSlot = null;
    redrawCurrent = null;
    clearTimeout(settleTimer);
    settleTimer = null;
  }

  function renderHeader() {
    return pageHead(
      t("添加渠道"),
      [h('a', { class: 'crumb', href: '#/channels' }, t("消息渠道")), t("添加渠道"), instanceName()],
      h('a', { class: 'btn', href: '#/channels' }, t("‹ 返回消息渠道")),
    );
  }

  function showWithHeader(...nodes) {
    headerSlot = h('div', {}, renderHeader());
    show(headerSlot, ...nodes);
  }

  function showResult(result, instanceApi) {
    let job = result.job ?? null;
    let connectorState = null;
    let postRestartTicks = 0;
    const connectorId = result.connectorId || result.channelType;

    const card = h('section', { class: 'panel form-card form-done-card' });
    showWithHeader(card);

    function drawDone() {
      const restarting = job && job.status === 'running';
      const restartFailed = job && job.status === 'failed';
      const connected = connectorState === 'connected';
      const thirdStep = result.restartRequired
        ? [t("配置已保存，请手动重启实例以加载新渠道"), 'warn']
        : restartFailed
          ? [t("实例重启失败：{0}", job.error || t("请查看实例日志")), 'bad']
          : restarting
            ? [t("正在重启实例并检查渠道连接…"), 'running']
            : connected
              ? [t("实例已重启，新渠道已连接就绪"), 'ok']
              : [t("实例已重启（当前渠道状态：{0}）", connectorState || t("初始化中")), 'ok'];

      const statusBadge = (tone) => (tone === 'running'
        ? h('span', { class: 'spin' })
        : h('span', { class: `step-check ${tone}` }, tone === 'bad' ? '✕' : tone === 'warn' ? '!' : '✓'));

      card.replaceChildren(
        h('div', { class: 'form-done-head' },
          channelLogo(connectorId, 'md'),
          h('div', { class: 'grow' },
            h('h2', {}, restarting ? t("渠道已保存，正在重启实例") : t("渠道添加完成")),
            h('p', { class: 'muted' }, result.address ? t("已接入邮箱 {0}", result.address) : t("新渠道已写入当前实例配置")))),
        h('div', { class: 'form-settle-steps' },
          h('div', { class: 'form-settle-row ok' }, statusBadge('ok'), h('span', {}, t("验证渠道凭证与绑定"))),
          h('div', { class: 'form-settle-row ok' }, statusBadge('ok'), h('span', {}, t("写入实例配置（已保留原有渠道）"))),
          h('div', { class: `form-settle-row ${thirdStep[1]}` }, statusBadge(thirdStep[1]), h('span', {}, thirdStep[0]))),
        result.firstMessageHint
          ? h('div', { class: 'banner warn form-done-tip' }, t("最后一步：请用手机微信给该机器人发送一条消息，以建立会话连接。"))
          : null,
        permissionsLine(h, result),
        Array.isArray(result.groups) && result.groups.length
          ? h('div', { class: 'form-guide' },
            h('div', { class: 'form-guide-title' }, t("已读取到 {0} 个 QQ 群（默认均已接入）", result.groups.length)),
            h('p', { class: 'muted' }, t("如需排除特定群，可编辑策略文件：{0}", result.policyPath || 'onebot-policy.json')))
          : null,
        h('div', { class: 'setup-actions form-actions' },
          h('a', { class: 'btn', href: '#/channels/new', onclick: (e) => { e.preventDefault(); void render(); } }, t("继续添加其他渠道")),
          h('span', { class: 'grow' }),
          h('a', { class: 'btn', href: '#/channels' }, t("返回消息渠道")),
          !restarting ? h('a', { class: 'btn primary', href: `#/channels/${encodeURIComponent(connectorId)}` }, t("查看该渠道 ›")) : null));
    }

    async function pollSettle() {
      if (!alive) return;
      try {
        if (job && job.status === 'running') {
          const svc = await instanceApi.service.read();
          if (!alive) return;
          if (svc?.job && svc.job.id === job.id) job = svc.job;
        }
        if (!job || job.status === 'succeeded') {
          const ch = await instanceApi.channels().catch(() => null);
          if (!alive) return;
          const matched = ch?.connectors?.find((item) => item.id === connectorId || item.id === result.channelType);
          if (matched) connectorState = matched.state;
        }
      } catch {}
      if (!alive) return;
      drawDone();
      if (job && job.status === 'running') {
        settleTimer = setTimeout(pollSettle, SETTLE_POLL_MS);
      } else if (job?.status === 'succeeded' && connectorState !== 'connected' && connectorState !== 'error' && postRestartTicks < 12) {
        postRestartTicks += 1;
        settleTimer = setTimeout(pollSettle, SETTLE_POLL_MS);
      } else {
        onInstancesChanged?.();
      }
    }

    redrawCurrent = drawDone;
    drawDone();
    onInstancesChanged?.();
    if (job && job.status === 'running') {
      settleTimer = setTimeout(pollSettle, SETTLE_POLL_MS);
    }
  }

  async function render() {
    cleanup();
    alive = true;
    const instanceApi = api();
    let catalog;
    try {
      catalog = await instanceApi.channelCatalog();
    } catch (error) {
      if (!alive) return;
      if (error?.status === 401) throw error;
      show(renderHeader(), h('div', { class: 'banner bad' }, errorText(error)));
      return;
    }
    if (!alive) return;
    if (!catalog.writable) {
      const renderGate = () => showWithHeader(
        renderAuthRequiredCard(
          h,
          t("先给管理台设置 API key"),
          t("在网页上添加渠道会修改实例配置并重启服务，只对配置了 API key 的管理台开放。在运行 SuperAgent 的机器上执行："),
        ),
      );
      redrawCurrent = renderGate;
      renderGate();
      return;
    }

    activeForm = createChannelForm({
      h,
      createSelect,
      channelLogo,
      mode: 'add',
      catalog,
      backHref: '#/channels',
      backLabel: t("取消"),
      onStart: async ({ channelType, payload, setPrimary, channelName }) => {
        const meta = catalog.channels.find((item) => item.id === channelType);
        if (meta?.sync) {
          const syncResult = await instanceApi.addChannel({
            revision: catalog.revision,
            channelType,
            channelName,
            payload,
          });
          return { syncResult };
        }
        const flow = await instanceApi.startChannelFlow({
          revision: catalog.revision,
          channelType,
          channelName,
          setPrimary,
          payload,
        });
        return { flow };
      },
      readFlow: (flowId, opts) => instanceApi.readChannelFlow(flowId, opts),
      submitFlowInput: (flowId, value) => instanceApi.submitChannelFlowInput(flowId, value),
      cancelFlow: (flowId) => instanceApi.cancelChannelFlow(flowId),
      onDone: (result) => {
        activeForm?.destroy?.();
        activeForm = null;
        showResult(result, instanceApi);
      },
    });

    redrawCurrent = null;
    showWithHeader(activeForm.el);
  }

  return {
    render,
    relabel() {
      if (!alive) return false;
      if (headerSlot) headerSlot.replaceChildren(renderHeader());
      if (activeForm) {
        activeForm.relabel();
        return true;
      }
      if (redrawCurrent) {
        redrawCurrent();
        return true;
      }
      return false;
    },
    leave: cleanup,
  };
}
