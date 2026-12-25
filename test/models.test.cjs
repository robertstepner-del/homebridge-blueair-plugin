const assert = require("node:assert/strict");
const { test } = require("node:test");
const { hap, flush, get, setup } = require("./helpers.cjs");

const { Service: S, Characteristic: C } = hap;

const set = (service, type, value) =>
  service.getCharacteristic(type).handleSetRequest(value);

const FLAGS = {
  standby: false,
  automode: false,
  nightmode: false,
  fanspeed: 37,
  brightness: 50,
};

test("a wick shows the life it has left", async (t) => {
  const { accessory, poll } = await setup(t, {
    standby: false,
    autorh: 50,
    wickusage: 60,
  });
  const wick = accessory.getService(S.FilterMaintenance);
  assert.equal(await get(wick, C.FilterLifeLevel), 40);
  assert.equal(await get(wick, C.FilterChangeIndication), 0);
  await poll({ states: { wickusage: 95 } });
  assert.equal(wick.getCharacteristic(C.FilterLifeLevel).value, 5);
  assert.equal(wick.getCharacteristic(C.FilterChangeIndication).value, 1);
});

test("the display comes back at the brightness set on the device", async (t) => {
  const { cloud, accessory, poll } = await setup(t, FLAGS);
  await poll({ states: { brightness: 80 } });
  await poll({ states: { brightness: 0 } });
  await set(accessory.getService(S.Lightbulb), C.On, true);
  await flush();
  assert.deepEqual(cloud.writes(), [["brightness", 80]]);
});

test("a status from before a change does not undo it", async (t) => {
  const { accessory, platform } = await setup(t, {
    ...FLAGS,
    childlock: false,
  });
  const purifier = accessory.getService(S.AirPurifier);
  const api = platform.blueAirApi;
  const getDeviceStatus = api.getDeviceStatus.bind(api);
  t.mock.method(api, "getDeviceStatus", async (...ids) => {
    const statuses = await getDeviceStatus(...ids);
    await set(purifier, C.LockPhysicalControls, 1);
    return statuses;
  });
  await platform.getValidDevicesStatus();
  await flush();
  assert.equal(await get(purifier, C.LockPhysicalControls), 1);
});
