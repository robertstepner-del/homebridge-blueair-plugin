const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  hap,
  fakeApi,
  fakeCloud,
  flush,
  startPlatform,
  useFakeClock,
} = require("./helpers.cjs");
const { BlueAirPlatform } = require("../dist/platform");

const NAME = "BlueairHomebridgePlugin";
const FORMER = "blueair-plugin";
const states = { standby: false, fanspeed: 11 };

test("the former platform name only tells what to change", () => {
  const platforms = {};
  require("..")({
    registerPlatform: (name, platform) => (platforms[name] = platform),
  });
  assert.deepEqual(Object.keys(platforms).sort(), [NAME, FORMER].sort());
  assert.equal(platforms[NAME], BlueAirPlatform);
  const schema = require("../config.schema.json");
  assert.equal(schema.pluginAlias, NAME);
  // Version 1.2.22 can have left a schema with the former name in the storage
  assert.equal(schema.dynamicSchemaVersion, undefined);

  const errors = [];
  const former = new platforms[FORMER]({ error: (line) => errors.push(line) });
  // Homebridge would hand cached accessories to a platform with this method
  assert.equal(former.configureAccessory, undefined);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes(`"platform": "${NAME}"`));
});

/** Starts two entries. The second one has the cached accessory. */
async function startBoth(t, secondConfig = {}) {
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: { ...states } });
  const api = fakeApi();
  const cached = new hap.Accessory("Bedroom", hap.uuid.generate("device"));
  // Homebridge starts both entries before it tells them that it is ready
  const ready = api.emit.bind(api);
  api.emit = () => {};
  const first = await startPlatform({}, {}, [], api);
  const second = await startPlatform(secondConfig, {}, [cached], api);
  ready("didFinishLaunching");
  await flush();
  assert.deepEqual([api.accessories, api.unregistered], [[], []]);
  assert.ok(cached.getService(hap.Service.AirPurifier));
  return { cloud, first, second };
}

test("a device in two entries stays with the entry that has it", async (t) => {
  const { cloud, first, second } = await startBoth(t);
  assert.equal(second.platform.devices.length, 1);
  assert.equal(first.platform.devices.length, 0);
  assert.equal(cloud.count("/accounts.login"), 1);
  assert.ok(first.logs.some((line) => line.includes("another entry")));
});

test("the other entry takes over a device that the first one cannot run", async (t) => {
  for (const config of [
    { region: "Russia" },
    { password: "" },
    { devices: [] },
    { devices: [{ id: "other", name: "Other" }] },
  ]) {
    await t.test(JSON.stringify(config), async (t) => {
      const { first } = await startBoth(t, config);
      assert.equal(first.platform.devices.length, 1);
    });
  }
});
