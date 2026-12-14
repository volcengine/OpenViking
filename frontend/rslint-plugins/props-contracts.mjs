import { group, rank } from './props-order.mjs';
const badBoolean =
  /^(?:is[A-Z]|disabled[A-Z]|disable[A-Z])|(?:Hidden|Visible)$/;
const invalidName =
  /^(?:dataSource|markDown|readonly|customPlaceHolder|onClick[A-Z].*)$|^on.*(?:Btn|Button|Icon|Element)(?:Click|Press|Tap)$|(?:URL|URI|HTML|API|MCP|RTL|ID)(?=$|[A-Z])|[A-Z]{3,}/;
function hasType(type, target) {
  if (!type) return false;
  if (type.type === target) return true;
  if (type.type === 'TSParenthesizedType')
    return hasType(type.typeAnnotation, target);
  return (
    type.type === 'TSUnionType' && type.types.some((t) => hasType(t, target))
  );
}
function check(kind, members, report, slots = false) {
  const props = members.filter(
    (m) => m.type === 'TSPropertySignature' && !m.computed,
  );
  const names = new Set(props.map((m) => m.key.name ?? m.key.value));
  let last = -1,
    previous,
    changing = false;
  const groups = new Set();
  for (const m of props) {
    const name = m.key.name ?? m.key.value;
    if (typeof name !== 'string') continue;
    const type = m.typeAnnotation?.typeAnnotation;
    const fail = (why) => report(m, name + ' — ' + why);
    if (slots) {
      if (
        kind === 'slots' &&
        (/^(?:[A-Z]|render[A-Z])|Slot$/.test(name) ||
          hasType(type, 'TSFunctionType'))
      )
        fail(
          'Use a camelCase region with ReactNode or ComponentType<RegionSlotProps>.',
        );
      continue;
    }
    if (kind === 'order') {
      const r = rank(name, names);
      if (r < last)
        fail(
          'Order identity, data, state groups, options, slots, labels, events, DOM and style.',
        );
      last = r;
    }
    if (
      kind === 'boolean' &&
      hasType(type, 'TSBooleanKeyword') &&
      badBoolean.test(name)
    )
      fail(
        'Name the state directly or use showX, canX, xEnabled or xDisabled.',
      );
    if (kind === 'naming' && invalidName.test(name))
      fail('Use domain terms, intent-based events and camelCase acronyms.');
    if (kind === 'slots') {
      if (/^(?:render(?!Item$)|customRender)|Slot$/.test(name))
        fail('Use slots for regions and renderItem for repeated items.');
      if (name === 'slots' && type?.type === 'TSTypeLiteral') {
        check(kind, type.members, report, true);
        for (const field of type.members)
          if (field.key && names.has(field.key.name))
            report(field, 'Use a single entry per region.');
      }
      if (name === 'children' && hasType(type, 'TSFunctionType'))
        fail('Use nodes for children.');
    }
    if (kind === 'controlled') {
      const key = group(name, names);
      if (
        /^default[A-Z]/.test(name) &&
        names.has('on' + name.slice(7) + 'Change') &&
        !key &&
        !['defaultExpandedUris', 'defaultExpansionSnapshot'].includes(name)
      )
        fail(
          'Declare the matching controlled value or name the notification explicitly.',
        );
      if (
        name === 'onValueChange' ||
        name === 'onActiveKeyChange' ||
        /^onSelectedKeys?Change$/.test(name)
      )
        fail('Use onChange, onActiveChange or onSelectionChange.');
      if (
        /^initial[A-Z]/.test(name) &&
        !names.has(name.replace(/^initial/, 'default'))
      )
        fail('Use defaultX for the initial value.');
      if (key && previous !== key && (groups.has(key) || name !== key))
        fail(
          'Keep the state first and its default and change handler adjacent.',
        );
      if (key && key === previous && changing && name.startsWith('default'))
        fail('Put the default before the change event.');
      changing = name.startsWith('on') && name.endsWith('Change');
      if (key) groups.add(key);
      previous = key;
    }
  }
}
// Follow local aliases and union branches. Only entry-point declarations and
// explicitly exposed parameter types enter the visitor, never a private *Props.
function visitor(kind, context) {
  const report = (node, reason) =>
    context.report({ node, messageId: 'contract', data: { reason } });
  return {
    Program(program) {
      const declarations = new Map();
      for (const s of program.body) {
        const d = s.declaration ?? s;
        if (d.id?.name) declarations.set(d.id.name, d);
      }
      const seen = new Set();
      function inspect(d, slots = false) {
        if (!d || seen.has(d)) return;
        seen.add(d);
        if (d.type === 'TSInterfaceDeclaration') {
          check(kind, d.body.body, report, slots);
          for (const base of d.extends ?? [])
            inspect(declarations.get(base.expression?.name), slots);
        } else if (d.type === 'TSTypeAliasDeclaration')
          inspect(d.typeAnnotation, slots);
        else if (d.type === 'TSTypeLiteral')
          check(kind, d.members, report, slots);
        else if (d.type === 'TSIntersectionType' || d.type === 'TSUnionType')
          for (const t of d.types) inspect(t, slots);
        else if (d.type === 'TSTypeReference')
          inspect(declarations.get(d.typeName?.name), slots);
        else if (d.type === 'TSParenthesizedType')
          inspect(d.typeAnnotation, slots);
      }
      for (const s of program.body) {
        if (s.type !== 'ExportNamedDeclaration') continue;
        const d = s.declaration;
        const name = d?.id?.name;
        if (!name) {
          for (const item of s.specifiers ?? []) {
            if (/Props$/.test(item.exported?.name))
              inspect(declarations.get(item.local?.name));
          }
          continue;
        }
        if (/Slots$/.test(name)) inspect(d, true);
        else if (/Props$/.test(name) || name === 'VikingBotInputFeatures')
          inspect(d);
        else if (d.type === 'FunctionDeclaration' && /^[A-Z]/.test(name))
          inspect(d.params[0]?.typeAnnotation?.typeAnnotation);
      }
    },
  };
}
export default {
  meta: { name: 'ov-ui' },
  rules: Object.fromEntries(
    ['order', 'boolean', 'controlled', 'slots', 'naming'].map((kind) => [
      'props-' + kind,
      {
        meta: {
          type: 'problem',
          schema: [],
          messages: { contract: '{{reason}}' },
        },
        create(context) {
          return visitor(kind, context);
        },
      },
    ]),
  ),
};
