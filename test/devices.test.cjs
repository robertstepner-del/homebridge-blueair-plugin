const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  hap,
  advance,
  fakeCloud,
  flush,
  get,
  record,
  setup,
  startPlatform,
  useFakeClock,
} = require("./helpers.cjs");

const { Service: S, Characteristic: C } = hap;
const MINUTE = 60 * 1000;
const PURIFIER = { standby: false, fanspeed: 11, automode: false };
const HUMIDIFIER = { standby: false, fanspeed: 11, autorh: 50, wlevel: 80 };
const TWO_DEVICES = {
  devices: [
    { id: "one", name: "One" },
    { id: "two", name: "Two" },
  ],
};

const set = (service, type, value) =>
  service.getCharacteristic(type).handleSetRequest(value);
const cachedAccessory = (name = "Bedroom", id = "device") =>
  new hap.Accessory(name, hap.uuid.generate(id));

test("air quality follows the reading of the same update", async (t) => {
  const { accessory, poll } = await setup(t, PURIFIER, {
    sensors: { pm2_5: 5 },
  });
  const sensor = accessory.getService(S.AirQualitySensor);
  assert.equal(await get(sensor, C.AirQuality), C.AirQuality.EXCELLENT);

  await poll({ sensors: { pm2_5: 120 } });
  assert.equal(sensor.getCharacteristic(C.AirQuality).value, 4);
  assert.equal(sensor.getCharacteristic(C.PM2_5Density).value, 120);

  // Above the top of the scale is the worst air, not the best
  await poll({ sensors: { pm2_5: 2000 } });
  assert.equal(await get(sensor, C.AirQuality), C.AirQuality.POOR);
  assert.equal(await get(sensor, C.PM2_5Density), 1000);

  await poll({ sensors: { pm2_5: 5 } });
  assert.equal(await get(sensor, C.AirQuality), C.AirQuality.EXCELLENT);
});

test("a config without device options gets the defaults", async (t) => {
  const { accessory, poll } = await setup(
    t,
    { ...PURIFIER, filterusage: 85, germshield: false },
    { config: { devices: [{ id: "device", name: "Bedroom" }] } },
  );
  const filter = accessory.getService(S.FilterMaintenance);
  const { CHANGE_FILTER, FILTER_OK } = C.FilterChangeIndication;
  // The alert comes when 10% of the filter life is left
  assert.equal(await get(filter, C.FilterChangeIndication), FILTER_OK);
  await poll({ states: { filterusage: 90 } });
  assert.equal(await get(filter, C.FilterChangeIndication), CHANGE_FILTER);
  assert.equal(await get(filter, C.FilterLifeLevel), 10);
  assert.ok(accessory.getServiceById(S.Switch, "GermShield"));
});

test("an option that is switched off hides its tile", async (t) => {
  const { accessory } = await setup(
    t,
    { ...PURIFIER, germshield: false },
    {
      config: {
        devices: [{ id: "device", name: "Bedroom", germShield: false }],
      },
    },
  );
  assert.equal(accessory.getServiceById(S.Switch, "GermShield"), undefined);
});

test("a humidifier is known by its states, whatever its name", async (t) => {
  // It was set up as an air purifier before
  const cached = cachedAccessory();
  cached.addService(S.AirPurifier);
  const { accessory, unregistered } = await setup(t, HUMIDIFIER, {
    cached: [cached],
  });
  assert.ok(accessory.getService(S.HumidifierDehumidifier));
  assert.equal(accessory.getService(S.AirPurifier), undefined);
  assert.deepEqual(unregistered, []);
});

test("a device that is missing at the start is added when it appears", async (t) => {
  const { cloud, platform, accessories, logs } = await setup(
    t,
    {},
    {
      deviceInfo: [record("one", "One", PURIFIER)],
      config: TWO_DEVICES,
    },
  );
  const names = () => accessories.map((a) => a.displayName);
  assert.deepEqual(names(), ["One"]);

  await advance(t, 5 * MINUTE, 5000);
  const warnings = () =>
    logs.filter((line) => line.includes("[Two] Device not found")).length;
  assert.equal(warnings(), 1);
  const asked = cloud.calls.filter((c) => c.path.endsWith("/r/initial"));
  assert.deepEqual(
    asked.at(-1).body.deviceconfigquery.map((query) => query.id),
    ["one", "two"],
  );

  // A record without states does not say what kind of device it is
  cloud.deviceInfo = [record("one", "One", PURIFIER), { id: "two" }];
  await advance(t, 3 * MINUTE, 5000);
  assert.equal(accessories.length, 1);

  cloud.deviceInfo = [
    record("one", "One", PURIFIER),
    record("two", "", HUMIDIFIER),
  ];
  await advance(t, 3 * MINUTE, 5000);
  assert.deepEqual(names(), ["One", "Two"]);
  assert.equal(platform.devices.length, 2);
  assert.equal(warnings(), 1);
});

test("an accessory that is no longer configured is removed", async (t) => {
  const kept = cachedAccessory();
  const gone = cachedAccessory("Office", "old-device");
  const { unregistered, platform } = await setup(t, PURIFIER, {
    cached: [kept, gone],
  });
  assert.deepEqual(unregistered, [gone]);
  assert.deepEqual(platform.accessories, [kept]);
});

test("nothing is removed while the account is not set up", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t);
  const cached = cachedAccessory("Office", "old-device");
  for (const config of [{ password: "" }, { devices: [] }, { devices: null }]) {
    const { unregistered } = await startPlatform(config, {}, [cached]);
    assert.deepEqual(unregistered, []);
  }
  assert.equal(cloud.calls.length, 0);
});

test("an unknown region does not stop Homebridge", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: { ...PURIFIER } });
  for (const config of [
    { region: "US" },
    { region: "" },
    { cloudRegion: "Europe" },
  ]) {
    const { logs } = await startPlatform(config);
    assert.ok(logs.some((line) => line.includes("Unknown region")));
    assert.ok(!logs.some((line) => line.includes("Retrying")));
  }
  await advance(t, 10 * MINUTE, 5000);
  assert.equal(cloud.calls.length, 0);
});

for (const pollingInterval of [0, -5, null, "abc", ""]) {
  test(`polling interval ${JSON.stringify(pollingInterval)} uses the default`, async (t) => {
    const { cloud } = await setup(t, PURIFIER, { config: { pollingInterval } });
    await advance(t, 10 * MINUTE, 5000);
    // At the start, 5 seconds later, then every 120 seconds
    assert.equal(cloud.count("/r/initial"), 6);
  });
}

test("the same device twice in the config is set up once", async (t) => {
  const device = { id: "device", name: "Bedroom" };
  const { platform, accessories, logs } = await setup(t, PURIFIER, {
    config: { devices: [device, { ...device }, {}, { id: 5 }] },
  });
  assert.ok(logs.some((line) => line.includes("more than once")));
  assert.equal(platform.devices.length, 1);
  assert.equal(accessories.length, 1);
});

test("a token that the cloud rejects is replaced once", async (t) => {
  const { cloud, platform } = await setup(t, PURIFIER);
  const [device] = platform.devices;
  assert.equal(cloud.count("/accounts.login"), 1);

  const fetchWithOldToken = globalThis.fetch;
  let rejected = 0;
  t.mock.method(globalThis, "fetch", async (address, options) => {
    if (options.headers.Authorization === "Bearer old" && ++rejected) {
      return new Response('{"message":"Unauthorized"}', { status: 401 });
    }
    return fetchWithOldToken(address, options);
  });

  // A token that is still new is kept, so that a cloud which keeps refusing
  // does not cause a login with every call
  platform.blueAirApi.accessToken = "old";
  assert.equal(await device.setState("standby", true), false);
  assert.equal(cloud.count("/accounts.login"), 1);
  assert.equal(rejected, 1);

  await advance(t, 31 * MINUTE, 5000);
  platform.blueAirApi.accessToken = "old";
  rejected = 0;
  assert.equal(await device.setState("standby", true), true);
  assert.equal(cloud.count("/accounts.login"), 2);
  assert.equal(rejected, 1);
  assert.deepEqual(cloud.writes(), [["standby", true]]);
});

test("a busy cloud is asked less often, not more", async (t) => {
  const { cloud } = await setup(t, PURIFIER);
  await advance(t, MINUTE, 5000);

  for (const refuse of [
    { status: 429, body: '{"message":"Too Many Requests"}' },
    { status: 229, body: "<html>busy</html>" },
  ]) {
    cloud.refuse = refuse;
    cloud.calls.length = 0;
    await advance(t, 10 * MINUTE, 5000);
    // One call at each polling time, with no quick retries in between
    assert.ok(cloud.count("/r/initial") <= 3, JSON.stringify(refuse));
    cloud.refuse = undefined;
    await advance(t, 10 * MINUTE, 5000);
  }
});

test("off is always sent, and cancels a waiting fan speed change", async (t) => {
  const { cloud, accessory } = await setup(t, { ...PURIFIER, standby: true });
  const purifier = accessory.getService(S.AirPurifier);

  // Switched on at the device since the last update
  cloud.states.standby = false;
  await set(purifier, C.Active, 0);
  await flush();
  assert.deepEqual(cloud.writes(), [["standby", true]]);

  cloud.calls.length = 0;
  await set(purifier, C.RotationSpeed, 100);
  await set(purifier, C.Active, 0);
  await advance(t, 2000, 100);
  assert.deepEqual(cloud.writes(), [["standby", true]]);
});

test("HomeKit is told when a change does not reach the device", async (t) => {
  const { cloud, accessory } = await setup(t, {
    ...PURIFIER,
    childlock: false,
  });
  const purifier = accessory.getService(S.AirPurifier);

  cloud.online = false;
  const change = assert.rejects(
    set(purifier, C.LockPhysicalControls, 1),
    (status) => status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
  );
  await advance(t, 30 * 1000, 500);
  await change;
  assert.equal(await get(purifier, C.LockPhysicalControls), 0);
});

test("a sensor tile stays when its reading is missing after a restart", async (t) => {
  const cached = cachedAccessory();
  const tile = cached.addService(S.TemperatureSensor, "Temp", "Temperature");
  const { accessory, poll } = await setup(t, PURIFIER, { cached: [cached] });
  assert.equal(
    accessory.getServiceById(S.TemperatureSensor, "Temperature"),
    tile,
  );
  assert.equal(
    accessory.getServiceById(S.HumiditySensor, "Humidity"),
    undefined,
  );

  // A reading that arrives later gets its tile without a restart
  await poll({ sensors: { t: 21, h: 44 } });
  assert.equal(tile.getCharacteristic(C.CurrentTemperature).value, 21);
  const humidity = accessory.getServiceById(S.HumiditySensor, "Humidity");
  assert.equal(await get(humidity, C.CurrentRelativeHumidity), 44);
});

test("one incomplete device record does not stop the others", async (t) => {
  const { platform } = await setup(
    t,
    {},
    {
      deviceInfo: [{ id: "two" }, record("one", "One", PURIFIER)],
      config: TWO_DEVICES,
    },
  );
  assert.deepEqual(
    platform.devices.map((device) => device.id),
    ["one"],
  );
});

test("frequent changes do not stop the status updates", async (t) => {
  const { cloud, platform } = await setup(t, { ...PURIFIER, childlock: false });
  const [device] = platform.devices;
  await advance(t, MINUTE, 5000);
  cloud.calls.length = 0;

  for (let minute = 0; minute < 30; minute++) {
    await device.setState("childlock", minute % 2 === 0);
    await advance(t, MINUTE, 5000);
  }
  // At least every second polling interval of 120 seconds
  assert.ok(cloud.count("/r/initial") >= 7, String(cloud.count("/r/initial")));
});

test("a kept sensor tile shows its last reading, not zero", async (t) => {
  const cached = cachedAccessory();
  cached
    .addService(S.TemperatureSensor, "Temp", "Temperature")
    .updateCharacteristic(C.CurrentTemperature, 21);
  const { accessory } = await setup(t, PURIFIER, { cached: [cached] });
  const tile = accessory.getServiceById(S.TemperatureSensor, "Temperature");
  assert.equal(await get(tile, C.CurrentTemperature), 21);
});

test("the night light keeps its level when switched on again", async (t) => {
  const { cloud, accessory } = await setup(t, {
    ...HUMIDIFIER,
    nlbrightness: 3,
  });
  const light = accessory.getServiceById(S.Lightbulb, "NightLight");

  await set(light, C.On, true);
  await advance(t, 2000, 100);
  assert.deepEqual(cloud.writes(), []);

  // Off cancels a brightness change that is still waiting
  await set(light, C.Brightness, 33);
  await set(light, C.On, false);
  await advance(t, 2000, 100);
  assert.deepEqual(cloud.writes(), [["nlbrightness", 0]]);
});

test("a fan tile that is switched off in the settings is removed", async (t) => {
  const cached = cachedAccessory();
  cached.addService(S.Fanv2, "Fan", "Fan");
  const { accessory } = await setup(t, HUMIDIFIER, {
    device: { showFanTile: false },
    cached: [cached],
  });
  assert.equal(accessory.getService(S.Fanv2), undefined);
  assert.ok(accessory.getService(S.HumidifierDehumidifier));
});

test("the fan speed is sent even if the device refuses to leave auto", async (t) => {
  const { cloud, accessory } = await setup(t, {
    ...PURIFIER,
    automode: true,
    nightmode: false,
  });
  const cloudFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (address, options) =>
    String(address).endsWith("/a/automode")
      ? new Response("{}", { status: 500 })
      : cloudFetch(address, options),
  );

  await set(accessory.getService(S.AirPurifier), C.RotationSpeed, 100);
  await advance(t, 30 * 1000, 500);
  assert.deepEqual(cloud.writes().at(-1), ["fanspeed", 64]);
});

test("night mode adds no display tile to a device without a display", async (t) => {
  const { platform, accessory } = await setup(t, {
    ...PURIFIER,
    nightmode: false,
  });
  await platform.devices[0].setState("nightmode", true);
  await flush();
  assert.equal(
    accessory.getServiceById(S.Lightbulb, "DisplayBrightness"),
    undefined,
  );
});

test("a change does not shorten the wait after an error", async (t) => {
  const { cloud, platform } = await setup(t, { ...PURIFIER, childlock: false });
  const [device] = platform.devices;
  await advance(t, MINUTE, 5000);

  // The cloud asks for fewer calls, and the next one is 240 seconds away
  cloud.refuse = { status: 429 };
  await advance(t, 2 * MINUTE, 5000);
  cloud.refuse = undefined;
  cloud.calls.length = 0;
  await device.setState("childlock", true);
  await advance(t, 3 * MINUTE, 5000);
  assert.equal(cloud.count("/r/initial"), 0);
  await advance(t, 2 * MINUTE, 5000);
  assert.equal(cloud.count("/r/initial"), 1);
});

test("changes a few seconds apart do not stop the status updates", async (t) => {
  const { cloud, platform } = await setup(t, { ...PURIFIER, childlock: false });
  const [device] = platform.devices;
  await advance(t, MINUTE, 5000);
  cloud.calls.length = 0;

  for (let step = 0; step < 120; step++) {
    await device.setState("childlock", step % 2 === 0);
    await advance(t, 5000, 1000);
  }
  // Ten minutes: at least every second polling interval of 120 seconds
  assert.ok(cloud.count("/r/initial") >= 2, String(cloud.count("/r/initial")));
});

test("a fan speed change leaves the target humidity alone", async (t) => {
  const { cloud, accessory } = await setup(
    t,
    { ...HUMIDIFIER, automode: true, nightmode: false, autorh: 55 },
    { sensors: { h: 47 } },
  );
  const humidifier = accessory.getService(S.HumidifierDehumidifier);

  for (const speed of [75, 25]) {
    await set(humidifier, C.RotationSpeed, speed);
    await advance(t, 5000, 100);
  }
  assert.deepEqual(cloud.writes(), [
    ["automode", false],
    ["fanspeed", 37],
    ["nightmode", true],
  ]);
  assert.equal(
    await get(humidifier, C.RelativeHumidityHumidifierThreshold),
    55,
  );
});

test("the fan speed is not changed without a request from HomeKit", async (t) => {
  const { cloud, accessory, poll } = await setup(
    t,
    { ...HUMIDIFIER, automode: false, nightmode: false },
    { sensors: { h: 40 } },
  );
  const humidifier = accessory.getService(S.HumidifierDehumidifier);
  await set(humidifier, C.RelativeHumidityHumidifierThreshold, 60);
  await advance(t, 5 * MINUTE, 5000);
  assert.deepEqual(cloud.writes(), [
    ["autorh", 60],
    ["automode", true],
  ]);

  // Switched off and on again at the device
  await poll({ states: { standby: true } });
  await poll({ states: { standby: false } });
  await advance(t, 5 * MINUTE, 5000);
  assert.equal(cloud.writes().length, 2);
});
