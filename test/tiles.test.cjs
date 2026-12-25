const assert = require("node:assert/strict");
const test = require("node:test");
const { hap, advance, flush, get, setup } = require("./helpers.cjs");

const { Characteristic: C, Service: S } = hap;
const ON = C.Active.ACTIVE;
const OFF = C.Active.INACTIVE;

const HUMIDIFIER = {
  standby: false,
  automode: false,
  nightmode: false,
  autorh: 50,
  wlevel: 80,
  fanspeed: 37,
  brightness: 60,
  nlbrightness: 0,
};
const TILE_NAMES = [
  "Auto Bedroom",
  "Night Mode Bedroom",
  "Night Light Bedroom",
];

const set = (service, type, value) =>
  service.getCharacteristic(type).handleSetRequest(value);

/** Starts a humidifier and finds the services of its tiles. */
async function start(t, states = {}, options = {}) {
  const started = await setup(t, { ...HUMIDIFIER, ...states }, options);
  const tile = (name, type) =>
    started.accessories
      .find(({ displayName }) => displayName === `${name} Bedroom`)
      ?.getService(type);
  return {
    ...started,
    humidifier: started.accessory.getService(S.HumidifierDehumidifier),
    auto: tile("Auto", S.Fanv2),
    night: tile("Night Mode", S.Fanv2),
    nightLight: tile("Night Light", S.Lightbulb),
    display: tile("Display", S.Lightbulb),
  };
}

test("a humidifier has its extra controls as tiles of their own", async (t) => {
  const { accessories, accessory, auto, night, nightLight } = await start(t);
  assert.deepEqual(
    accessories.map(({ displayName }) => displayName),
    ["Bedroom", ...TILE_NAMES],
  );
  assert.equal(accessory.getService(S.Lightbulb), undefined);
  for (const tile of [auto, night]) {
    assert.equal(tile.testCharacteristic(C.RotationSpeed), false);
  }
  await set(nightLight, C.On, true);
  assert.equal(await get(nightLight, C.Brightness), 66);
});

test("other devices have no tiles", async (t) => {
  for (const [name, { autorh, wlevel, ...states }] of [
    ["purifier", HUMIDIFIER],
    ["2-in-1", { ...HUMIDIFIER, mode: 1, hummode: true }],
  ]) {
    await t.test(name, async (t) => {
      const { accessories } = await setup(t, states);
      assert.equal(accessories.length, 1);
      assert.ok(accessories[0].getServiceById(S.Lightbulb, "NightLight"));
    });
  }
});

test("each tile can be switched off, and the display is off by default", async (t) => {
  const { accessories, display } = await start(
    t,
    {},
    {
      device: {
        showAutoTile: false,
        showNightModeTile: false,
        showNightLightTile: false,
        showDisplayTile: true,
      },
    },
  );
  assert.equal(accessories.length, 2);
  assert.equal(await get(display, C.Brightness), 60);
});

test("the fan slider sets the speed only", async (t) => {
  const { cloud, humidifier, poll } = await start(t, { fanspeed: 0 });
  for (const [percent, speed] of [
    [33, 11],
    [66.66667, 37],
    [100, 64],
  ]) {
    await set(humidifier, C.RotationSpeed, percent);
    await advance(t, 1000, 100);
    assert.deepEqual(cloud.writes().at(-1), ["fanspeed", speed]);
    assert.equal(
      Math.round(await get(humidifier, C.RotationSpeed)),
      Math.round(percent),
    );
  }
  assert.equal(cloud.writes().length, 3);
  // Slower than low is not low
  await poll({ states: { automode: true, fanspeed: 5 } });
  assert.equal(await get(humidifier, C.RotationSpeed), 0);
});

test("night mode goes back to auto only if auto was on before", async (t) => {
  for (const automode of [true, false]) {
    await t.test(`auto ${automode}`, async (t) => {
      const { cloud, humidifier, auto, night } = await start(t, { automode });
      await set(night, C.Active, ON);
      await flush();
      assert.equal(await get(auto, C.Active), OFF);
      assert.equal(await get(night, C.Active), ON);
      assert.equal(await get(humidifier, C.Active), ON);
      assert.equal(await get(humidifier, C.RotationSpeed), 0);

      await set(night, C.Active, OFF);
      await flush();
      assert.equal(await get(night, C.Active), OFF);
      assert.equal(cloud.states.automode, automode);
    });
  }
});

test("auto and night mode end each other", async (t) => {
  const { cloud, auto, night } = await start(t, { nightmode: true });
  await set(auto, C.Active, ON);
  assert.deepEqual(cloud.writes(), [
    ["nightmode", false],
    ["automode", true],
  ]);
  assert.equal(await get(night, C.Active), OFF);
  await set(auto, C.Active, OFF);
  assert.deepEqual(cloud.writes().at(-1), ["automode", false]);
});

test("a tile wakes the device, and is off while the device is off", async (t) => {
  const { cloud, auto, poll } = await start(t, {
    standby: true,
    automode: true,
  });
  assert.equal(await get(auto, C.Active), OFF);
  await set(auto, C.Active, OFF);
  assert.deepEqual(cloud.writes(), []);
  await set(auto, C.Active, ON);
  assert.deepEqual(cloud.writes(), [["standby", false]]);
  await poll({ states: { standby: true } });
  assert.equal(auto.getCharacteristic(C.Active).value, OFF);
});

test("a fan speed soon after the night mode tile waits for the device", async (t) => {
  const { cloud, humidifier, night } = await start(t, { nightmode: true });
  await set(night, C.Active, OFF);
  await set(humidifier, C.RotationSpeed, 67);
  await advance(t, 1500, 100);
  assert.deepEqual(cloud.writes(), [["nightmode", false]]);
  await advance(t, 1000, 100);
  assert.deepEqual(cloud.writes().at(-1), ["fanspeed", 37]);
});

test("a target chosen in night mode starts auto, within the device's range", async (t) => {
  const { cloud, humidifier } = await start(t, { nightmode: true });
  const target = C.RelativeHumidityHumidifierThreshold;
  await set(humidifier, target, 95);
  await advance(t, 1000, 100);
  assert.deepEqual(cloud.writes(), [
    ["autorh", 80],
    ["nightmode", false],
    ["automode", true],
  ]);
  assert.equal(humidifier.getCharacteristic(target).value, 80);
});

test("a tile shows an error if the change does not reach the device", async (t) => {
  const { cloud, night, auto } = await start(t, { automode: true });
  cloud.refuse = { status: 400 };
  await assert.rejects(set(night, C.Active, ON));
  cloud.refuse = undefined;
  assert.equal(await get(night, C.Active), OFF);
  assert.equal(await get(auto, C.Active), ON);
});

test("changes made on the device reach the tiles", async (t) => {
  const { auto, night, humidifier, poll } = await start(t);
  await poll({ states: { automode: true } });
  assert.equal(auto.getCharacteristic(C.Active).value, ON);
  await poll({ states: { automode: false, nightmode: true } });
  assert.equal(auto.getCharacteristic(C.Active).value, OFF);
  assert.equal(night.getCharacteristic(C.Active).value, ON);
  assert.equal(humidifier.getCharacteristic(C.RotationSpeed).value, 0);
});

test("cached tiles are kept, and removed once they are not used", async (t) => {
  const names = (list) => list.map(({ displayName }) => displayName);
  for (const [name, states, device, removed] of [
    ["kept without their state", { nlbrightness: undefined }, {}, []],
    ["switched off", {}, { showAutoTile: false }, ["Auto Bedroom"]],
    ["device is a 2-in-1", { mode: 1, hummode: true }, {}, TILE_NAMES],
    ["device removed", {}, { id: "other" }, ["Bedroom", ...TILE_NAMES]],
  ]) {
    await t.test(name, async (t) => {
      let cached;
      await t.test("first start", async (t) => {
        cached = (await start(t)).accessories;
      });
      await t.test("next start", async (t) => {
        const next = await setup(
          t,
          { ...HUMIDIFIER, ...states },
          { cached, device },
        );
        assert.deepEqual(names(next.unregistered), removed);
        assert.deepEqual(names(next.accessories), []);
      });
    });
  }
});
