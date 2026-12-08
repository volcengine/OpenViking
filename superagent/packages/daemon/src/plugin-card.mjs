// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import { randomUUID } from 'node:crypto';
import { plain, md } from './command-cards.mjs';
import { dshHost } from './dsh-host/manager.mjs';
import { settingsFile, readSelection, selectionFor, revision, readPluginStatus, workerPluginCatalog, validateSelection, saveSelection } from './dsh-host/plugin-settings.mjs';
export const PLUGIN_CARD = 'superagent_plugins';
const card = (title, elements) => ({ schema: '2.0', config: { width_mode: 'fill', update_multi: true },
  header: { title: plain(title) }, body: { elements } });
const message = text => card('DSH Worker 插件', [{ tag: 'markdown', content: md(text) }]);
const identity = event => JSON.stringify([event.source, event.chatId, event.senderId]);
const allowed = (event, connectors) => event.chatType === 'p2p' && event.senderType === 'user' && connectors.isOwner(event);

// Tokens bind the authenticated owner/chat, expire, and are consumed before
// applying. A stale/forwarded/replayed card cannot overwrite settings.
export class PluginCards {
  constructor({ config, settings, tasks, connectors, inventory = () => dshHost(config).pluginInventory(), now = Date.now }) {
    Object.assign(this, { config, settings, tasks, connectors, inventory, now });
    this.forms = new Map();
  }
  target(scope) {
    if (scope === 'defaults') {
      if (this.settings?.preferred() !== 'dsh') throw new Error('请先在 /runtime 中将 Worker 设为 DSH');
      return;
    }
    const task = /^t[0-9]{1,6}$/.test(scope) && this.tasks?.get(scope);
    if (!task || task.runtime !== 'dsh') throw new Error('请选择 DSH 任务：/plugin t编号');
  }
  async open(command, event) {
    if (!allowed(event, this.connectors)) return { ok: false, text: '仅限 owner 在私聊中管理 Worker 插件。' };
    if (event.source !== 'lark') return { ok: false, text: '插件选择卡目前请在飞书私聊使用。' };
    const scope = command.arg || 'defaults';
    this.target(scope);
    const state = readSelection(settingsFile(this.config.dataDir));
    const catalog = workerPluginCatalog(this.config.dataDir);
    const selection = selectionFor(state, scope);
    let inventory = [], inventoryNote = '';
    try { inventory = await this.inventory(); } catch { inventoryNote = '宿主插件目录暂不可用，请稍后重新 /plugin；以下为 Worker 已配置目录。'; }
    const token = randomUUID();
    for (const [key, value] of this.forms) if (value.until <= this.now()) this.forms.delete(key);
    if (this.forms.size >= 100) this.forms.delete(this.forms.keys().next().value);
    this.forms.set(token, { scope, who: identity(event), seen: revision(state), catalog: JSON.stringify(catalog), until: this.now() + 600000 });
    const values = action => ({ [PLUGIN_CARD]: action, token });
    const controls = catalog.flatMap((row, i) => [{ tag: 'markdown', content: md(row.label) }, {
      tag: 'select_static', name: `plugin_${i}`, width: 'fill',
      initial_option: String(selection[row.id] ?? row.enabled),
      options: [[true, '开启'], [false, '关闭']].map(([value, label]) => ({ text: plain(label), value: String(value) })),
    }]);
    const modules = new Set(catalog.flatMap(row => row.modules));
    const hostRows = [...new Map(inventory.filter(row => !modules.has(row.module)).map(row => [JSON.stringify([row.module, row.enabled, row.phase]), row])).values()].map(row => ({
      plugin: md(row.module), status: row.phase === 'active' ? '宿主运行中' : row.enabled ? '宿主未就绪' : '宿主已关闭',
      scope: '共享宿主组件，不支持按 Worker 单独开关',
    }));
    const status = scope === 'defaults' ? null : readPluginStatus(this.config.dataDir, scope);
    const statusText = scope === 'defaults' ? '这是默认选择；单个任务的加载结果请用 /plugin t编号 查看。'
      : status?.state === 'failed' ? '上次加载失败，请查看任务报告。'
      : status?.state === 'loaded' && catalog.every(row => (status.plugins?.[row.id] ?? row.enabled) === (selection[row.id] ?? row.enabled))
        ? '当前选择已在该任务最近一次开始工作时加载。' : '当前选择尚未加载，等待该任务下一次开始工作。';
    const elements = [{ tag: 'markdown', content: statusText }, { tag: 'markdown', content: scope === 'defaults'
      ? '**作用范围：Worker 默认设置。** 新建任务及未单独设置的任务，下次开始工作时采用；正在执行的这一轮保持不变。用 /plugin t编号 单独设置任务。'
      : `**仅影响 ${md(scope)} 及其子代理。** 确认后保存，下次开始工作时加载；不打断当前轮次，不重启实例。` },
    { tag: 'form', name: 'plugins', elements: [...controls, {
      tag: 'button', name: 'confirm', text: plain('确认应用'), type: 'primary', form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: values('apply') }],
    }, { tag: 'button', name: 'cancel', text: plain('取消'), behaviors: [{ type: 'callback', value: values('cancel') }] }] },
    { tag: 'markdown', content: '自动审核会额外调用模型，拒绝或审核失败时不执行操作；Ralph 仅在明确要求时运行。关闭插件不删除已有任务板、子代理或工作树。' }];
    if (inventoryNote) elements.push({ tag: 'markdown', content: inventoryNote });
    if (hostRows.length) elements.push({ tag: 'collapsible_panel', expanded: false, header: { title: { tag: 'markdown', content: '其他已加载插件与限制' } }, elements: [{
      tag: 'table', page_size: 10, row_height: 'auto', columns: [['plugin', '插件'], ['status', '状态'], ['scope', '限制']].map(([name, display_name]) => ({ name, display_name, data_type: 'lark_md', width: 'auto' })), rows: hostRows,
    }] });
    const output = card('DSH Worker 插件选择', elements);
    if (Buffer.byteLength(JSON.stringify(output)) > 29000) {
      this.forms.delete(token);
      throw new Error('插件目录超出卡片容量，未生成不完整的选择卡');
    }
    return { ok: true, text: '请选择插件，确认后保存；下次 Worker 开始工作时加载。', card: output };
  }
  apply(event) {
    if (!allowed(event, this.connectors)) return null;
    const interaction = event.data?.interaction;
    const { token, [PLUGIN_CARD]: action } = interaction?.value ?? {};
    const form = this.forms.get(token);
    if (!form || form.who !== identity(event) || form.until <= this.now()) return message('卡片已过期，请重新 /plugin。');
    this.forms.delete(token);
    if (action === 'cancel') return message('已取消，设置未修改。');
    if (action !== 'apply') return message('无效操作，设置未修改。');
    try {
      this.target(form.scope);
      const catalog = workerPluginCatalog(this.config.dataDir);
      if (JSON.stringify(catalog) !== form.catalog) throw new Error('插件目录已变化，请重新 /plugin');
      const submitted = interaction.form;
      if (!submitted || catalog.some((_, i) => !['true', 'false'].includes(submitted[`plugin_${i}`]))) throw new Error('选择内容不完整，请重新 /plugin');
      const selection = validateSelection(catalog, catalog.filter((_, i) => submitted[`plugin_${i}`] === 'true').map(row => row.id));
      saveSelection(settingsFile(this.config.dataDir), form.scope, selection, form.seen);
      return message(`已保存${form.scope === 'defaults' ? ' Worker 默认设置' : ` ${form.scope} 设置`}，等待下次 Worker 开始工作时加载。当前轮次未改变；加载失败会作为任务失败报告，不会显示为已开启。`);
    } catch (error) { return message(`未应用：${error.message}`); }
  }
}
