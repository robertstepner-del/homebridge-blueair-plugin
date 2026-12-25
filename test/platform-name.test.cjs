const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const {
  hap,
  fakeApi,
  fakeCloud,
  flush,
  startPlatform,
  storage,
  useFakeClock,
} = require("./helpers.cjs");

const NAME = "BlueairHomebridgePlugin";
const FORMER = "blueair-plugin";
const SCHEMA = join(storage, ".homebridge-blueair-plugin-v1.schema.json");
const states = { standby: false, fanspeed: 11 };

test("both platform names are registered", () => {
  const names = [];
  require("..")({ registerPlatform: (name) => names.push(name) });
  assert.deepEqual(names.sort(), [FORMER, NAME].sort());
  assert.equal(require("../config.schema.json").pluginAlias, NAME);
});

test("an entry with the former name keeps its accessories and settings screen", async (t) => {
  useFakeClock(t);
  fakeCloud(t, { states: { ...states } });
  const cached = new hap.Accessory("Bedroom", hap.uuid.generate("device"));
  const { accessories, unregistered } = await startPlatform(
    { platform: `homebridge-blueair-plugin.${FORMER}` },
    {},
    [cached],
  );
  assert.ok(cached.getService(hap.Service.AirPurifier));
  assert.deepEqual([accessories, unregistered], [[], []]);
  const schema = JSON.parse(readFileSync(SCHEMA, "utf8"));
  assert.equal(schema.pluginAlias, FORMER);
  assert.ok(schema.schema.properties.region);

  await startPlatform({ platform: NAME });
  assert.equal(existsSync(SCHEMA), false);
});

/** Starts an entry under each name. The former one has the cached accessory. */
async function startBoth(t, formerConfig = {}) {
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: { ...states } });
  const api = fakeApi();
  const cached = new hap.Accessory("Bedroom", hap.uuid.generate("device"));
  // Homebridge starts both entries before it tells them that it is ready
  const ready = api.emit.bind(api);
  api.emit = () => {};
  const current = await startPlatform({ platform: NAME }, {}, [], api);
  const former = await startPlatform(
    { platform: FORMER, ...formerConfig },
    {},
    [cached],
    api,
  );
  ready("didFinishLaunching");
  await flush();
  assert.deepEqual([api.accessories, api.unregistered], [[], []]);
  assert.ok(cached.getService(hap.Service.AirPurifier));
  return { cloud, current, former };
}

test("a device under both names stays with the entry that has it", async (t) => {
  const { cloud, current, former } = await startBoth(t);
  assert.equal(former.platform.devices.length, 1);
  assert.equal(current.platform.devices.length, 0);
  assert.equal(cloud.count("/accounts.login"), 1);
  assert.ok(current.logs.some((line) => line.includes(`"${FORMER}" entry`)));
});

test("the other entry takes over a device that the first one cannot run", async (t) => {
  for (const config of [
    { region: "Russia" },
    { password: "" },
    { devices: [] },
    { devices: [{ id: "other", name: "Other" }] },
  ]) {
    await t.test(JSON.stringify(config), async (t) => {
      const { current } = await startBoth(t, config);
      assert.equal(current.platform.devices.length, 1);
    });
  }
});
