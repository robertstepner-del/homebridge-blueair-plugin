const assert = require("node:assert/strict");
const { test } = require("node:test");
const { getModeControls } = require("../dist/modes");
const { hap, flush, get, setup: start } = require("./helpers.cjs");

const { Service: S, Characteristic: C } = hap;
const ON = C.Active.ACTIVE;
const OFF = C.Active.INACTIVE;
const { AUTO, MANUAL } = C.TargetAirPurifierState;

const COMBO = {
  standby: false,
  mode: 2,
  hummode: true,
  autorh: 40,
  wlevel: 50,
  fanspeed: 11,
  brightness: 50,
  filterusage: 24,
};
const COMBO_PRO = {
  standby: false,
  mainmode: 5,
  humsubmode: 3,
  apsubmode: 1,
  autorh: 55,
  wlevel: 75,
  fanspeed: 50,
  brightness: 0,
  filterusage: 0,
};

async function setup(t, states, options) {
  const started = await start(t, states, options);
  const purifier = started.accessory.getService(S.AirPurifier);
  // The humidifier of a combo device is a tile, so another accessory
  const find = (type, name = "") =>
    [started.accessory, ...started.accessories]
      .filter(({ displayName }) => displayName.startsWith(name))
      .map((accessory) => accessory.getService(type))
      .find(Boolean);
  const humidifier = find(S.HumidifierDehumidifier);
  const night = find(S.Fanv2, "Night Mode");
  const set = async (service, type, value) => {
    await service.getCharacteristic(type).handleSetRequest(value);
    t.mock.timers.tick(500);
    await flush();
  };
  return { ...started, find, purifier, humidifier, night, set };
}

test("both kinds of combo device show a purifier and a humidifier", async (t) => {
  for (const [name, states] of Object.entries({ COMBO, COMBO_PRO })) {
    await t.test(name, async (t) => {
      const { purifier, humidifier } = await setup(t, states, {
        // This model name alone used to make it a humidifier only
        device: { model: "2-in-1 Purify + Humidify" },
        sensors: { h: 35 },
      });
      assert.equal(await get(purifier, C.Active), ON);
      assert.equal(await get(humidifier, C.Active), ON);
      assert.equal(await get(humidifier, C.CurrentRelativeHumidity), 35);
      assert.equal(
        await get(humidifier, C.RelativeHumidityHumidifierThreshold),
        states.autorh,
      );
      assert.equal(await get(humidifier, C.WaterLevel), states.wlevel);
    });
  }
});

test("other devices are not treated as a combo", async (t) => {
  for (const state of [
    { automode: true, autorh: 50 },
    { mainmode: 0, apsubmode: 2 },
  ]) {
    assert.equal(getModeControls(state).humidifier, undefined);
  }

  await t.test("purifier", async (t) => {
    const { purifier, humidifier } = await setup(t, {
      standby: false,
      automode: true,
      fanspeed: 11,
    });
    assert.ok(purifier);
    assert.equal(humidifier, undefined);
  });
  await t.test("humidifier", async (t) => {
    const { purifier, humidifier, set, cloud } = await setup(
      t,
      { standby: false, automode: false, autorh: 50, wlevel: 50, fanspeed: 11 },
      { device: { name: "Humidifier" } },
    );
    assert.equal(purifier, undefined);
    assert.equal(await get(humidifier, C.WaterLevel), 50);
    await set(humidifier, C.RelativeHumidityHumidifierThreshold, 60);
    assert.deepEqual(cloud.writes(), [
      ["autorh", 60],
      ["automode", true],
    ]);
  });
});

test("the humidifier turns off without stopping the purifier", async (t) => {
  for (const [states, name, off, on] of [
    [COMBO, "hummode", false, true],
    [COMBO_PRO, "mainmode", 0, 5],
  ]) {
    await t.test(name, async (t) => {
      const { cloud, purifier, humidifier, set } = await setup(t, states);
      await set(humidifier, C.Active, OFF);
      assert.equal(await get(humidifier, C.Active), OFF);
      assert.equal(await get(purifier, C.Active), ON);
      await set(humidifier, C.Active, ON);
      assert.deepEqual(cloud.writes(), [
        [name, off],
        [name, on],
      ]);
    });
  }
});

test("turning the humidifier on wakes the device", async (t) => {
  const { cloud, humidifier, set } = await setup(t, {
    ...COMBO,
    standby: true,
    hummode: false,
  });
  await set(humidifier, C.Active, ON);
  assert.deepEqual(cloud.writes(), [
    ["standby", false],
    ["hummode", true],
  ]);
});

test("auto mode uses the preset of the device", async (t) => {
  await t.test("2-in-1", async (t) => {
    const { cloud, purifier, set } = await setup(t, COMBO);
    assert.equal(await get(purifier, C.TargetAirPurifierState), AUTO);
    await set(purifier, C.TargetAirPurifierState, MANUAL);
    assert.deepEqual(cloud.writes(), [["mode", 1]]);
  });
  await t.test("2-in-1 Pro that only purifies", async (t) => {
    const { cloud, purifier, set } = await setup(t, {
      ...COMBO_PRO,
      mainmode: 0,
      humsubmode: 2,
    });
    assert.equal(await get(purifier, C.TargetAirPurifierState), MANUAL);
    await set(purifier, C.TargetAirPurifierState, AUTO);
    assert.deepEqual(cloud.writes(), [
      ["mainmode", 5],
      ["humsubmode", 2],
    ]);
  });
});

test("the fan slider picks one of four speeds in manual mode", async (t) => {
  const { cloud, purifier, set } = await setup(t, COMBO);
  for (const percent of [100, 75, 50, 25]) {
    await set(purifier, C.RotationSpeed, percent);
    assert.equal(await get(purifier, C.RotationSpeed), percent);
  }
  assert.deepEqual(cloud.writes(), [
    ["mode", 1],
    ["fanspeed", 91],
    ["fanspeed", 64],
    ["fanspeed", 37],
    ["fanspeed", 11],
  ]);
});

test("the target humidity does not change the preset", async (t) => {
  const { cloud, humidifier, set } = await setup(t, COMBO);
  await set(humidifier, C.RelativeHumidityHumidifierThreshold, 55);
  assert.deepEqual(cloud.writes(), [["autorh", 55]]);
});

test("a combo device is split into tiles", async (t) => {
  for (const [name, states, names] of [
    ["2-in-1", COMBO, ["Bedroom", "Humidifier Bedroom", "Night Mode Bedroom"]],
    [
      "2-in-1 Pro",
      { ...COMBO_PRO, nlbrightness: 0 },
      [
        "Bedroom",
        "Humidifier Bedroom",
        "Night Mode Bedroom",
        "Night Light Bedroom",
      ],
    ],
  ]) {
    await t.test(name, async (t) => {
      const { accessory, accessories } = await setup(t, states, {
        // Stored by the settings screen of earlier versions
        device: { nightLight: true, nightMode: true },
      });
      assert.deepEqual(
        accessories.map(({ displayName }) => displayName),
        names,
      );
      for (const type of [S.HumidifierDehumidifier, S.Fanv2, S.Switch]) {
        assert.equal(accessory.getService(type), undefined);
      }
      assert.equal(
        accessory.getServiceById(S.Lightbulb, "NightLight"),
        undefined,
      );
    });
  }
  await t.test("tiles switched off", async (t) => {
    const { accessories } = await setup(
      t,
      { ...COMBO_PRO, nlbrightness: 0 },
      { device: { showNightModeTile: false, showNightLightTile: false } },
    );
    assert.equal(accessories.length, 2);
  });
});

test("night mode ends in the preset from before", async (t) => {
  for (const [name, states, attribute, preset] of [
    ["2-in-1 in auto", COMBO, "mode", 2],
    ["2-in-1 in manual", { ...COMBO, mode: 1 }, "mode", 1],
    ["2-in-1 Pro in auto", { ...COMBO_PRO, humsubmode: 2 }, "humsubmode", 2],
  ]) {
    await t.test(name, async (t) => {
      const { cloud, night, purifier, set } = await setup(t, states);
      await set(night, C.Active, ON);
      assert.equal(await get(night, C.Active), ON);
      assert.equal(await get(purifier, C.TargetAirPurifierState), MANUAL);
      await set(night, C.Active, OFF);
      assert.equal(await get(night, C.Active), OFF);
      assert.deepEqual(cloud.writes(), [
        [attribute, 3],
        [attribute, preset],
      ]);
    });
  }
});

test("auto in the purifier's menu ends night mode", async (t) => {
  const { cloud, night, purifier, set } = await setup(t, COMBO_PRO);
  assert.equal(await get(night, C.Active), ON);
  await set(purifier, C.TargetAirPurifierState, AUTO);
  assert.equal(night.getCharacteristic(C.Active).value, OFF);
  assert.deepEqual(cloud.writes(), [["humsubmode", 2]]);
});

test("changes made on the device reach HomeKit", async (t) => {
  const { humidifier, purifier, poll } = await setup(t, COMBO, {
    sensors: { h: 35 },
  });
  const state = C.CurrentHumidifierDehumidifierState;
  const value = (service, type) => service.getCharacteristic(type).value;

  await poll({ states: { mode: 1, autorh: 45 } });
  assert.equal(value(purifier, C.TargetAirPurifierState), MANUAL);
  assert.equal(value(humidifier, C.RelativeHumidityHumidifierThreshold), 45);
  assert.equal(value(humidifier, state), state.HUMIDIFYING);
  await poll({ sensors: { h: 45 } });
  assert.equal(value(humidifier, state), state.IDLE);
  await poll({ states: { wlevel: 0 }, sensors: { h: 35 } });
  assert.equal(value(humidifier, state), state.IDLE);
  assert.equal(value(humidifier, C.WaterLevel), 0);
  await poll({ states: { standby: true } });
  assert.equal(value(humidifier, C.Active), OFF);
  assert.equal(value(purifier, C.Active), OFF);
});

test("a device cached as a humidifier becomes a combo", async (t) => {
  const cached = new hap.Accessory("Bedroom", hap.uuid.generate("device"));
  cached
    .addService(S.HumidifierDehumidifier)
    .setCharacteristic(C.RotationSpeed, 50);
  cached.addService(S.Fanv2, "Fan", "Fan");
  const { accessory, humidifier } = await setup(t, COMBO, { cached: [cached] });
  assert.ok(accessory.getService(S.AirPurifier));
  assert.equal(accessory.getService(S.HumidifierDehumidifier), undefined);
  assert.equal(accessory.getService(S.Fanv2), undefined);
  assert.equal(humidifier.testCharacteristic(C.RotationSpeed), false);
});

test("the humidifier that version 1.2.22 had in the purifier moves out", async (t) => {
  const cached = new hap.Accessory("Bedroom", hap.uuid.generate("device"));
  cached.addService(S.AirPurifier);
  cached.addService(S.FilterMaintenance);
  for (const [type, id] of [
    [S.HumidifierDehumidifier, "Humidifier"],
    [S.FilterMaintenance, "Wick"],
    [S.Lightbulb, "NightLight"],
    [S.Switch, "NightMode"],
  ]) {
    cached.addService(type, id, id);
  }
  const { accessory, humidifier } = await setup(
    t,
    { ...COMBO, wickusage: 47 },
    { cached: [cached] },
  );
  assert.deepEqual(
    accessory.services.map(({ subtype }) => subtype).filter(Boolean),
    ["DisplayBrightness"],
  );
  assert.equal(await get(humidifier, C.WaterLevel), 50);
});

test("a target set on a humidifier reaches HomeKit", async (t) => {
  for (const target of ["autorh", "HumidityTarget"]) {
    await t.test(target, async (t) => {
      const states = { standby: false, fanspeed: 11, [target]: 50 };
      const { humidifier, poll } = await setup(t, states, {
        device: { name: "Humidifier" },
      });
      await poll({ states: { [target]: 45 } });
      assert.equal(
        humidifier.getCharacteristic(C.RelativeHumidityHumidifierThreshold)
          .value,
        45,
      );
    });
  }
});
