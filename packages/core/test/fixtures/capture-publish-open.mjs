import assert from "node:assert/strict";
import { register } from "node:module";

const asModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const driver = new URL("../../../driver-browser/src/index.mjs", import.meta.url).href;
const loader = asModule(`
  let fixture;
  export function initialize(data) { fixture = data; }
  export async function resolve(specifier, context, nextResolve) {
    const resolved = await nextResolve(specifier, context);
    if (context.parentURL === fixture.adapter && resolved.url === fixture.driver) {
      return { url: fixture.stub, shortCircuit: true };
    }
    return resolved;
  }
`);

/** 拦截测试专用模块的浏览器入口，调用到这里就停，确保不打开浏览器。 */
export async function capturePublishOpen(adapterUrl, input) {
  const adapter = new URL(adapterUrl);
  adapter.searchParams.set("stub-open-account", "1");
  const stub = asModule(`
    export * from ${JSON.stringify(driver)};
    export let options;
    export async function openAccount(input) {
      options = input;
      throw new Error("离线测试：已捕获浏览器参数");
    }
    // ${adapter.href}
  `);
  register(loader, { parentURL: import.meta.url, data: { adapter: adapter.href, driver, stub } });
  const { default: tested } = await import(adapter.href);
  await assert.rejects(tested.publish(input), /离线测试：已捕获浏览器参数/);
  return (await import(stub)).options;
}
