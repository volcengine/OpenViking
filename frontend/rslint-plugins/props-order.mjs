// 对声明本身排序。继承的字段在基类检查，不强制把 Pick 展平成重复声明。
const identity =
  /^(id|key|kind|requestKey|scopeKey|listKey|commandHistoryKey)$/;
const data =
  /^(rows|records|history|messages|attachments|references|sessions|quickInputs|options|visibleOptions|total|items|data|tabs|steps|features|notices|trackedTasks|extraNotices|commands|commandGroups|quickCommands|modes|name|title|description|details|text|output|request|status|activation|apiKey|rootUri|dashboardKinds|userId|accountId|resourceId)$/;
const controlled =
  /^(value|selectedKeys?|activeKey|step|query|draft|mode|uri|open|agentConnectOpen|days|page)$/;
function owner(name) {
  if (name === 'onChange') return 'value';
  if (name === 'onActiveChange') return 'activeKey';
  if (name === 'onSelectionChange') return 'selectedKey';
  const stem = /^(?:default([A-Z]\w*)|on([A-Z]\w*)Change)$/.exec(name);
  const key = stem?.[1] ?? stem?.[2];
  return key && key[0].toLowerCase() + key.slice(1);
}
export function group(name, names) {
  const suffix = name[0]?.toUpperCase() + name.slice(1);
  if (names.has('default' + suffix) || names.has('on' + suffix + 'Change'))
    return name;
  if (controlled.test(name)) return name;
  const key = owner(name);
  if (key === 'selectedKey' && names.has('selectedKeys')) return 'selectedKeys';
  return key && names.has(key) ? key : undefined;
}
export function rank(name, names) {
  if (group(name, names)) return 2;
  if (identity.test(name)) return 0;
  if (data.test(name)) return 1;
  if (/(ClassName|Style)$|^(className|style)$/.test(name)) return 8;
  if (/^(aria-|aria[A-Z]|role$|tabIndex$)|Ref$/.test(name)) return 7;
  if (/^on[A-Z]/.test(name)) return 6;
  if (name === 'labels') return 5;
  if (
    /Slots$|^(slots|children|renderItem|actions|header|footer|media|intro|extra|emptyState|agentPanelPlaceholder|illustration)$/.test(
      name,
    )
  )
    return 4;
  return 3;
}
