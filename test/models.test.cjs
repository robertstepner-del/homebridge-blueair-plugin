const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  hap,
  advance,
  flush,
  get,
  setup,
  startPlatform,
} = require("./helpers.cjs");

const { Service: S, Characteristic: C } = hap;
const { AUTO, MANUAL } = C.TargetAirPurifierState;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const set = (service, type, value) =>
  service.getCharacteristic(type).handleSetRequest(value);

/** Moves the fan slider and returns what the device was sent. */
async function slide(t, { cloud, accessory }, percent, wait = 5000) {
  cloud.calls.length = 0;
  await set(accessory.getService(S.AirPurifier), C.RotationSpeed, percent);
  await advance(t, wait, 100);
  return cloud.writes();
}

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

test("presets in one state work like the usual flags", async (t) => {
  const started = await setup(t, {
    standby: false,
    apsubmode: 2,
    fanspeed: 11,
  });
  const { accessory, cloud } = started;
  const purifier = accessory.getService(S.AirPurifier);
  assert.equal(await get(purifier, C.TargetAirPurifierState), AUTO);

  await set(purifier, C.TargetAirPurifierState, MANUAL);
  await flush();
  assert.deepEqual(cloud.writes(), [["apsubmode", 1]]);
  assert.deepEqual(await slide(t, started, 25), [["apsubmode", 3]]);
  assert.equal(await get(purifier, C.RotationSpeed), 25);
  assert.deepEqual(await slide(t, started, 75), [
    ["apsubmode", 1],
    ["fanspeed", 37],
  ]);
});

// As reported by a device (SKU 113836)
const MINI_RESTFUL = {
  standby: false,
  mainmode: 0,
  apsubmode: 1,
  fanspeed: 51,
  brightness: 40,
  nlstepless: 0,
  childlock: false,
  filterusage: 3,
};
const MREST = { configuration: { hw: "mrest" } };

test("Mini Restful has night mode and three fan speeds, but no auto", async (t) => {
  const started = await setup(t, MINI_RESTFUL, MREST);
  const purifier = started.accessory.getService(S.AirPurifier);
  const target = purifier.getCharacteristic(C.TargetAirPurifierState);
  assert.deepEqual(target.props.validValues, [MANUAL]);
  assert.equal(await get(purifier, C.RotationSpeed), 75);
  for (const [percent, writes] of [
    [50, [["fanspeed", 11]]],
    [75, [["fanspeed", 51]]],
    [100, [["fanspeed", 91]]],
    [25, [["apsubmode", 3]]],
    [
      100,
      [
        ["apsubmode", 1],
        ["fanspeed", 91],
      ],
    ],
  ]) {
    assert.deepEqual(await slide(t, started, percent), writes);
    assert.equal(await get(purifier, C.RotationSpeed), percent);
  }
});

test("Mini Restful that was cached in auto goes to manual", async (t) => {
  const first = await setup(t, { ...MINI_RESTFUL, nlstepless: 5 }, MREST);
  clearTimeout(first.platform.polling);
  const { accessory } = first;
  const target = accessory
    .getService(S.AirPurifier)
    .getCharacteristic(C.TargetAirPurifierState);
  target.setProps({ validValues: [MANUAL, AUTO] }).updateValue(AUTO);
  await startPlatform({}, {}, [accessory]);
  assert.equal(target.value, MANUAL);
  assert.equal(await target.handleGetRequest(), MANUAL);
});

test("the night light of Mini Restful is a dimmer", async (t) => {
  const { accessory, cloud, platform, poll } = await setup(
    t,
    MINI_RESTFUL,
    MREST,
  );
  const light = accessory.getServiceById(S.Lightbulb, "NightLight");
  const change = async (type, value) => {
    await set(light, type, value);
    await advance(t, 1000, 100);
  };
  assert.equal(await get(light, C.On), false);
  await change(C.On, true);
  await change(C.Brightness, 37);
  await change(C.On, false);
  await change(C.On, true); // at the level from before
  assert.deepEqual(cloud.writes(), [
    ["nlstepless", 100],
    ["nlstepless", 37],
    ["nlstepless", 0],
    ["nlstepless", 37],
  ]);
  await poll({ states: { nlstepless: 62 } });
  assert.equal(light.getCharacteristic(C.Brightness).value, 62);
  assert.equal(light.getCharacteristic(C.On).value, true);

  // Homebridge restarts while the light is off
  await change(C.On, false);
  clearTimeout(platform.polling);
  const restarted = await startPlatform({}, {}, [accessory]);
  cloud.calls.length = 0;
  await change(C.On, true);
  assert.deepEqual(cloud.writes(), [["nlstepless", 62]]);
  clearTimeout(restarted.platform.polling);
});

test("ComfortPure uses the preset and fan speed of its main mode", async (t) => {
  for (const [mainmode, preset, speed] of [
    [0, "apsubmode", "fsp0"],
    [1, "heatsubmode", "heatfs"],
    [2, "coolsubmode", "coolfs"],
  ]) {
    await t.test(preset, async (t) => {
      const started = await setup(t, {
        standby: false,
        mainmode,
        apsubmode: 1,
        heatsubmode: 1,
        coolsubmode: 1,
        fsp0: 11,
        heatfs: 11,
        coolfs: 11,
        [preset]: 2,
        [speed]: 64,
      });
      const purifier = started.accessory.getService(S.AirPurifier);
      assert.equal(await get(purifier, C.TargetAirPurifierState), AUTO);
      assert.equal(await get(purifier, C.RotationSpeed), 75);
      assert.deepEqual(await slide(t, started, 100), [
        [preset, 1],
        [speed, 91],
      ]);
    });
  }
});

test("full speed is the top gear of the device", async (t) => {
  for (const [hw, top] of [
    ["high_1.5", 91],
    ["nb_h_1.0", 91],
    ["hum2_s", 64],
    [undefined, 64],
  ]) {
    await t.test(`${hw}`, async (t) => {
      const started = await setup(
        t,
        { ...FLAGS, fanspeed: top },
        { configuration: { hw } },
      );
      const purifier = started.accessory.getService(S.AirPurifier);
      assert.equal(await get(purifier, C.RotationSpeed), 100);
      const writes = await slide(t, started, 100);
      assert.deepEqual(writes.at(-1), ["fanspeed", top]);
    });
  }
});

test("leaving night mode sends the fan speed after two seconds", async (t) => {
  for (const [name, states] of [
    ["AirPurifier", FLAGS],
    ["HumidifierDehumidifier", { ...FLAGS, autorh: 50 }],
    ["Fanv2", { ...FLAGS, autorh: 50 }],
  ]) {
    await t.test(name, async (t) => {
      const { cloud, accessory } = await setup(t, {
        ...states,
        nightmode: true,
      });
      await set(accessory.getService(S[name]), C.RotationSpeed, 75);
      await advance(t, 2000, 100);
      assert.deepEqual(cloud.writes(), [["nightmode", false]]);
      await advance(t, 1000, 100);
      // Sent even though it is the speed from before night mode
      assert.deepEqual(cloud.writes().at(-1), ["fanspeed", 37]);
    });
  }
});

test("a newer change replaces a fan speed that still waits", async (t) => {
  const started = await setup(t, { ...FLAGS, nightmode: true });
  await slide(t, started, 100, 1000);
  const purifier = started.accessory.getService(S.AirPurifier);
  await set(purifier, C.TargetAirPurifierState, AUTO);
  await advance(t, 5000, 100);
  assert.deepEqual(started.cloud.writes().at(-1), ["automode", true]);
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

test("a combo device has a filter and a wick", async (t) => {
  const { accessories } = await setup(t, {
    standby: false,
    mode: 1,
    hummode: true,
    filterusage: 10,
    wickusage: 60,
  });
  const lives = accessories
    .flatMap(({ services }) => services)
    .filter(({ UUID }) => UUID === S.FilterMaintenance.UUID)
    .map((service) => get(service, C.FilterLifeLevel));
  assert.deepEqual(await Promise.all(lives), [90, 40]);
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

test("two quick fan speed changes end at the second one", async (t) => {
  const { cloud, accessory } = await setup(t, { ...FLAGS, automode: true });
  const cloudFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...call) => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    return cloudFetch(...call);
  });
  const purifier = accessory.getService(S.AirPurifier);
  await set(purifier, C.RotationSpeed, 25);
  await advance(t, 600, 100);
  await set(purifier, C.RotationSpeed, 75);
  await advance(t, 10_000, 100);
  assert.equal(cloud.states.nightmode, false);
  assert.deepEqual(cloud.writes().at(-1), ["fanspeed", 37]);
  assert.equal(await get(purifier, C.RotationSpeed), 75);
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

test("auto wins over a fan speed chosen just before it", async (t) => {
  for (const wait of [100, 600]) {
    await t.test(`${wait} ms after the slider`, async (t) => {
      const { cloud, accessory } = await setup(t, { ...FLAGS, automode: true });
      const cloudFetch = globalThis.fetch;
      t.mock.method(globalThis, "fetch", async (...call) => {
        await new Promise((resolve) => setTimeout(resolve, 800));
        return cloudFetch(...call);
      });
      const purifier = accessory.getService(S.AirPurifier);
      await set(purifier, C.RotationSpeed, 75);
      await advance(t, wait, 100);
      const auto = set(purifier, C.TargetAirPurifierState, AUTO);
      await advance(t, 10_000, 100);
      await auto;
      assert.equal(cloud.states.automode, true);
      assert.equal(await get(purifier, C.TargetAirPurifierState), AUTO);
    });
  }
});

test("the fan slider does not jump back while leaving night mode", async (t) => {
  const { accessory } = await setup(t, {
    ...FLAGS,
    nightmode: true,
    fanspeed: 11,
  });
  const speed = accessory
    .getService(S.AirPurifier)
    .getCharacteristic(C.RotationSpeed);
  const shown = new Set();
  speed.on("change", ({ newValue }) => shown.add(newValue));
  await speed.handleSetRequest(100);
  await advance(t, 5000, 100);
  assert.deepEqual([...shown], [100]);
});
