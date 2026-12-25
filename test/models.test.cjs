const assert = require("node:assert/strict");
const { test } = require("node:test");
const { hap, advance, flush, get, setup } = require("./helpers.cjs");

const { Service: S, Characteristic: C } = hap;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const set = (service, type, value) =>
  service.getCharacteristic(type).handleSetRequest(value);

const FLAGS = {
  standby: false,
  automode: false,
  nightmode: false,
  fanspeed: 37,
  brightness: 50,
};

const datapoint = (...values) => [
  `${Math.floor(Date.now() / 1000)}`,
  ...values,
];

test("readings that the status leaves out come from the telemetry", async (t) => {
  const ds = { b5m: { sn: ["t", "h", "fsp0"] }, rt5s: { sn: ["h", "rssi"] } };
  const { cloud, accessory, poll, logs } = await setup(
    t,
    { standby: false, autorh: 50, wlevel: 80, fanspeed: 11 },
    {
      configuration: { hw: "hum2_s", ds },
      telemetry: { sensors: ["t", "h"], datapoints: [datapoint("21.5", "44")] },
    },
  );
  const humidifier = accessory.getService(S.HumidifierDehumidifier);
  const temperature = accessory.getService(S.TemperatureSensor);
  assert.deepEqual(cloud.telemetryQueries, [["t", "h"]]);
  assert.equal(await get(humidifier, C.CurrentRelativeHumidity), 44);
  assert.equal(await get(temperature, C.CurrentTemperature), 21.5);

  await poll();
  assert.equal(cloud.telemetryQueries.length, 1, "asked once in five minutes");

  cloud.telemetry = undefined;
  await advance(t, 30 * MINUTE, 5000);
  assert.ok(cloud.telemetryQueries.length > 5);
  assert.equal(await get(humidifier, C.CurrentRelativeHumidity), 44);
  const warnings = logs.filter((line) => line.includes("sensor readings"));
  assert.equal(warnings.filter((line) => line.startsWith("warn")).length, 1);

  // An hour old reading is not current, but HomeKit still needs a number
  const tile = accessory.getService(S.HumiditySensor);
  assert.equal(await get(tile, C.StatusActive), true);
  await advance(t, HOUR, 5000);
  assert.equal(await get(tile, C.StatusActive), false);
  assert.equal(await get(humidifier, C.CurrentRelativeHumidity), 44);
});

test("no telemetry is asked for if the status has every reading", async (t) => {
  const { cloud, accessory } = await setup(t, FLAGS, {
    sensors: { pm2_5: "12", t: "19" }, // some devices send text
    configuration: { ds: { rt5m: { sn: ["pm2_5", "t", "fsp0", "rssi"] } } },
  });
  assert.equal(cloud.telemetryQueries.length, 0);
  const temperature = accessory.getService(S.TemperatureSensor);
  assert.equal(await get(temperature, C.CurrentTemperature), 19);
});

test("a humidifier without any reading yet has a valid humidity", async (t) => {
  const { accessory } = await setup(t, { standby: false, autorh: 50 });
  const humidifier = accessory.getService(S.HumidifierDehumidifier);
  assert.equal(await get(humidifier, C.CurrentRelativeHumidity), 0);
  // This tile can start automations, so it waits for a real reading
  assert.equal(accessory.getService(S.HumiditySensor), undefined);
});

test("air quality only shows the sensors that the device has", async (t) => {
  const { accessory } = await setup(t, FLAGS, { sensors: { pm2_5: 4 } });
  const tile = accessory.getService(S.AirQualitySensor);
  assert.equal(tile.testCharacteristic(C.PM2_5Density), true);
  assert.equal(tile.testCharacteristic(C.PM10Density), false);
  assert.equal(tile.testCharacteristic(C.VOCDensity), false);
});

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

test("an empty tank shows as no water and not humidifying", async (t) => {
  const { accessory, poll } = await setup(t, {
    standby: false,
    autorh: 50,
    fanspeed: 11,
    wshortage: false,
  });
  const humidifier = accessory.getService(S.HumidifierDehumidifier);
  const { HUMIDIFYING, IDLE } = C.CurrentHumidifierDehumidifierState;
  const state = C.CurrentHumidifierDehumidifierState;
  assert.equal(await get(humidifier, state), HUMIDIFYING);
  await poll({ states: { wshortage: true } });
  assert.equal(humidifier.getCharacteristic(C.WaterLevel).value, 0);
  assert.equal(humidifier.getCharacteristic(state).value, IDLE);
});

test("the display comes back at the brightness set on the device", async (t) => {
  const { cloud, accessory, poll } = await setup(t, FLAGS);
  await poll({ states: { brightness: 80 } });
  await poll({ states: { brightness: 0 } });
  await set(accessory.getService(S.Lightbulb), C.On, true);
  await flush();
  assert.deepEqual(cloud.writes(), [["brightness", 80]]);
});

test("a humidifier in auto mode is idle once the target is reached", async (t) => {
  const { accessory, poll } = await setup(
    t,
    { standby: false, automode: true, autorh: 45, wlevel: 80, fanspeed: 11 },
    { sensors: { h: 47 } },
  );
  const { HUMIDIFYING, IDLE } = C.CurrentHumidifierDehumidifierState;
  const state = accessory
    .getService(S.HumidifierDehumidifier)
    .getCharacteristic(C.CurrentHumidifierDehumidifierState);
  assert.equal(await state.handleGetRequest(), IDLE);
  await poll({ sensors: { h: 44 } });
  assert.equal(state.value, HUMIDIFYING);
  await poll({ sensors: { h: 45 } });
  assert.equal(state.value, IDLE);
  await poll({ states: { automode: false } });
  assert.equal(state.value, HUMIDIFYING);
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

test("a purifier's humidity is not current without new readings", async (t) => {
  const { cloud, accessory } = await setup(t, FLAGS, {
    configuration: { ds: { rt5m: { sn: ["t", "h"] } } },
    telemetry: { sensors: ["t", "h"], datapoints: [datapoint("21", "44")] },
  });
  const tile = accessory.getService(S.HumiditySensor);
  assert.equal(await get(tile, C.StatusActive), true);
  cloud.telemetry = { sensors: ["t", "h"], datapoints: [] };
  await advance(t, 2 * HOUR, 5000);
  assert.equal(await get(tile, C.StatusActive), false);
  assert.equal(await get(tile, C.CurrentRelativeHumidity), 44);
  const temperature = accessory.getService(S.TemperatureSensor);
  assert.equal(await get(temperature, C.CurrentTemperature), 21);
});
