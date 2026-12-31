/** The OpenViking managed services, in the order every picker lists them. Keys of one are not valid on the other. */
export const MANAGED_SERVICES = Object.freeze({
  volcengine: Object.freeze({
    label: "Volcengine",
    url: "https://api.vikingdb.cn-beijing.volces.com/openviking",
    consoleUrl: "https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing",
  }),
  byteplus: Object.freeze({
    label: "BytePlus",
    url: "https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking",
    consoleUrl: "https://console.byteplus.com/vikingdb/openviking/region:openviking+ap-southeast-1",
  }),
});

/** The managed service on the host of `url`, a valid absolute URL; undefined for any other server. */
export function managedServiceAt(url) {
  const { host } = new URL(url);
  return Object.values(MANAGED_SERVICES).find((service) => new URL(service.url).host === host);
}
