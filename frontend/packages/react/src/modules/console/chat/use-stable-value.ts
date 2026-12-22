import { useRef } from 'react';

function equal(
  left: unknown,
  right: unknown,
  seen: WeakMap<object, WeakSet<object>>,
): boolean {
  if (Object.is(left, right)) return true;
  if (
    typeof left !== 'object' ||
    left === null ||
    typeof right !== 'object' ||
    right === null
  ) {
    return false;
  }
  const pairs = seen.get(left);
  if (pairs?.has(right)) return true;
  if (pairs) {
    pairs.add(right);
  } else {
    seen.set(left, new WeakSet([right]));
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => equal(value, right[index], seen))
    );
  }
  const prototype = Object.getPrototypeOf(left) as object | null;
  if (
    prototype !== Object.getPrototypeOf(right) ||
    (prototype !== Object.prototype && prototype !== null)
  ) {
    return false;
  }
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        equal(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
          seen,
        ),
    )
  );
}

export function useStableValue<T>(value: T): T {
  const stable = useRef(value);
  if (!equal(stable.current, value, new WeakMap())) {
    stable.current = value;
  }
  return stable.current;
}
