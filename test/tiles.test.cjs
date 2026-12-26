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
    tank: tile("Water Tank", S.ContactSensor),
    wick: tile("Wick Dry", S.Fanv2),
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

test("a night light level that rounds to off shows as off", async (t) => {
  const { nightLight } = await start(t);
  await set(nightLight, C.Brightness, 10);
  await advance(t, 1000);
  assert.equal(nightLight.getCharacteristic(C.On).value, false);
  assert.equal(nightLight.getCharacteristic(C.Brightness).value, 0);
});

test("a night mode that fails half way is not left for auto later", async (t) => {
  const { accessory, cloud, night, poll } = await start(t, { automode: true });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const isNight = options.body && JSON.parse(options.body).n === "nightmode";
    return isNight ? new Response("{}", { status: 400 }) : fetch(url, options);
  });
  await assert.rejects(set(night, C.Active, ON));
  assert.equal(cloud.states.automode, false);
  assert.ok(!accessory.context.resumeAuto);
  await poll({ states: { nightmode: true } });
  assert.equal(night.getCharacteristic(C.Active).value, ON);
});

test("a scene with auto on and night mode off ends in auto", async (t) => {
  const { auto, night, cloud } = await start(t, { nightmode: true });
  await Promise.all([set(auto, C.Active, ON), set(night, C.Active, OFF)]);
  assert.equal(cloud.states.automode, true);
  assert.equal(cloud.states.nightmode, false);
});

test("a purifier has no tiles", async (t) => {
  const { autorh, wlevel, ...states } = HUMIDIFIER;
  const { accessories } = await setup(t, states);
  assert.equal(accessories.length, 1);
  assert.ok(accessories[0].getServiceById(S.Lightbulb, "NightLight"));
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

test("the water tank sensor is open while the tank is empty", async (t) => {
  const device = { showWaterTankTile: true };
  const { CONTACT_DETECTED: CLOSED, CONTACT_NOT_DETECTED: OPEN } =
    C.ContactSensorState;
  for (const [name, states, filled, empty] of [
    ["water level", {}, { wlevel: 10 }, { wlevel: 0 }],
    [
      "shortage flag",
      { wlevel: undefined, wshortage: false },
      { wshortage: false },
      { wshortage: true },
    ],
    [
      "2-in-1",
      { automode: undefined, mode: 1, hummode: true },
      { wlevel: 10 },
      { wlevel: 0 },
    ],
  ]) {
    await t.test(name, async (t) => {
      const { tank, poll } = await start(t, states, { device });
      const shown = () => tank.getCharacteristic(C.ContactSensorState).value;
      assert.equal(await get(tank, C.ContactSensorState), CLOSED);
      await poll({ states: empty });
      assert.equal(shown(), OPEN);
      await poll({ states: filled });
      assert.equal(shown(), CLOSED);
    });
  }
  await t.test("off by default", async (t) => {
    assert.equal((await start(t)).tank, undefined);
  });
});

test("the wick is dried from a tile of its own", async (t) => {
  for (const [name, states] of [
    ["humidifier", {}],
    ["2-in-1", { automode: undefined, mode: 1, hummode: true }],
  ]) {
    await t.test(name, async (t) => {
      const { cloud, wick, poll } = await start(t, {
        ...states,
        standby: true,
        wickdrys: false,
      });
      assert.equal(await get(wick, C.Active), OFF);
      await set(wick, C.Active, ON);
      assert.equal(await get(wick, C.Active), ON);
      // Done, and started by the device itself
      await poll({ states: { wickdrys: false } });
      assert.equal(wick.getCharacteristic(C.Active).value, OFF);
      await poll({ states: { wickdrys: true } });
      assert.equal(wick.getCharacteristic(C.Active).value, ON);
      await set(wick, C.Active, OFF);
      assert.deepEqual(cloud.writes(), [
        ["wickdrys", true],
        ["wickdrys", false],
      ]);
    });
  }
  for (const [name, states, device] of [
    ["not without the state", {}, {}],
    ["switched off", { wickdrys: false }, { showWickDryTile: false }],
  ]) {
    await t.test(name, async (t) => {
      assert.equal((await start(t, states, { device })).wick, undefined);
    });
  }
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
  const combo = { mode: 1, hummode: true };
  const all = ["Bedroom", ...TILE_NAMES];
  for (const [name, states, device, removed, added = []] of [
    ["kept without their state", { nlbrightness: undefined }, {}, []],
    ["switched off", {}, { showAutoTile: false }, ["Auto Bedroom"]],
    [
      "a 2-in-1",
      combo,
      {},
      ["Auto Bedroom", "Night Light Bedroom"],
      ["Humidifier Bedroom", "DermaSense Bedroom", "Mood Light Bedroom"],
    ],
    ["device removed", {}, { id: "other" }, all],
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
        assert.deepEqual(names(next.accessories), added);
      });
    });
  }
});
