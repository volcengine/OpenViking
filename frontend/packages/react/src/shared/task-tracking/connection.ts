import type { TaskSource, TaskService } from './types.js';
import type { MonitoringBinding } from '../monitoring/binding.js';

type Connection = { service: TaskService; monitoring?: MonitoringBinding };
const connections = new WeakMap<TaskSource, Set<Connection>>();

/** A shared polling identity outlives individual Console frames. Use a mounted
 * transport with its matching monitoring binding, never a departed sibling. */
export function attachTaskConnection(
  source: TaskSource,
  connection: Connection,
) {
  let active = connections.get(source);
  if (!active) {
    active = new Set();
    connections.set(source, active);
  }
  const mounted = active;
  mounted.add(connection);
  const update = () => {
    const retained = [...mounted];
    const next = retained.find((item) => item.monitoring) ?? retained[0];
    source.monitoring = next?.monitoring;
    if (next) source.service = next.service;
  };
  update();
  return () => {
    mounted.delete(connection);
    update();
  };
}
