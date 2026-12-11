/** 首次访问时生成普通文案对象，同时保留旧导出的枚举、展开和写入行为。 */
export function lazyLabelSnapshot<T extends object>(getLabels: () => T): T {
  const target = {} as T;
  let initialized = false;

  const read = () => {
    if (!initialized) {
      Object.defineProperties(
        target,
        Object.getOwnPropertyDescriptors(getLabels()),
      );
      initialized = true;
    }
    return target;
  };

  return new Proxy(target, {
    get: (_, key, receiver) => Reflect.get(read(), key, receiver),
    has: (_, key) => Reflect.has(read(), key),
    ownKeys: () => Reflect.ownKeys(read()),
    getOwnPropertyDescriptor: (_, key) =>
      Reflect.getOwnPropertyDescriptor(read(), key),
    set: (_, key, value, receiver) => Reflect.set(read(), key, value, receiver),
    defineProperty: (_, key, descriptor) =>
      Reflect.defineProperty(read(), key, descriptor),
    deleteProperty: (_, key) => Reflect.deleteProperty(read(), key),
    preventExtensions: () => Reflect.preventExtensions(read()),
  });
}
