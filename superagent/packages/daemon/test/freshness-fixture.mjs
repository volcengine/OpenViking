export function beforeFreshnessCheck(service, callback) {
  const deliver = service.deliver.bind(service);
  service.deliver = async (options) => {
    await callback({ action: options.action, decision: options.fence });
    return deliver(options);
  };
}
