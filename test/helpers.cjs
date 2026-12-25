const { EventEmitter } = require("node:events");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const hap = require("hap-nodejs");
const { BlueAirPlatform } = require("../dist/platform");
const { defaultDeviceConfig } = require("../dist/utils");

const storage = mkdtempSync(join(tmpdir(), "blueair-"));

const flush = async () => {
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const useFakeClock = (t) =>
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

/** Moves the mocked clock forward, letting pending work finish on the way. */
async function advance(t, ms, step = 1000) {
  for (let passed = 0; passed < ms; passed += step) {
    t.mock.timers.tick(step);
    await flush();
  }
}

/** A device as the cloud reports it. */
const record = (id, name, states, sensors = {}, configuration = {}) => ({
  id,
  configuration: {
    di: { name, hw: configuration.hw },
    ds: configuration.ds,
  },
  sensordata: Object.entries(sensors).map(([n, v]) => ({ n, v })),
  states: Object.entries(states).map(([n, value]) =>
    typeof value === "boolean" ? { n, vb: value } : { n, v: value },
  ),
});

/** Replaces fetch with a small Blueair cloud that records every request. */
function fakeCloud(t, { login = {}, states = {}, username = "user-id" } = {}) {
  const cloud = {
    calls: [],
    login,
    states,
    online: true,
    sensors: {},
    telemetryQueries: [],
  };
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), { status });

  t.mock.method(globalThis, "fetch", async (address, options) => {
    const url = new URL(address);
    const body = options.body && JSON.parse(options.body);
    cloud.calls.push({ host: url.host, path: url.pathname, body, options });
    if (!cloud.online) {
      throw new TypeError("fetch failed");
    }
    if (url.pathname === "/accounts.login") {
      return reply({
        errorCode: 0,
        sessionInfo: { sessionToken: "token", sessionSecret: "secret" },
        ...cloud.login,
      });
    }
    if (url.pathname === "/accounts.getJWT") {
      return reply({ errorCode: 0, id_token: "jwt" });
    }
    if (url.pathname.endsWith("/c/login")) {
      const claims = username
        ? Buffer.from(JSON.stringify({ username })).toString("base64url")
        : "not-json";
      return reply({
        access_token: `head.${claims}.sign`,
        id_token: "id-token",
      });
    }
    if (cloud.refuse) {
      return new Response(cloud.refuse.body ?? "{}", {
        status: cloud.refuse.status,
      });
    }
    if (url.pathname.endsWith("/r/initial")) {
      return reply({
        deviceInfo: cloud.deviceInfo ?? [
          record(
            "device",
            "Bedroom",
            cloud.states,
            cloud.sensors,
            cloud.configuration,
          ),
        ],
      });
    }
    if (url.pathname.endsWith("/r/telemetry/5m/historical")) {
      cloud.telemetryQueries.push(url.searchParams.getAll("s"));
      return cloud.telemetry ? reply([cloud.telemetry]) : reply({}, 500);
    }
    if (body?.n && url.pathname.includes("/a/")) {
      cloud.states[body.n] = body.v ?? body.vb;
      return reply({});
    }
    return reply({}, 404);
  });

  cloud.count = (path) =>
    cloud.calls.filter((call) => call.path.endsWith(path)).length;
  cloud.writes = () =>
    cloud.calls
      .filter((call) => call.path.includes("/a/"))
      .map(({ body }) => [body.n, body.v ?? body.vb]);
  return cloud;
}

const get = (service, type) =>
  service.getCharacteristic(type).handleGetRequest();

class FakePlatformAccessory extends hap.Accessory {
  context = {};
}

/** The parts of Homebridge that the platform uses. */
const fakeApi = () => {
  const accessories = [];
  const unregistered = [];
  return Object.assign(new EventEmitter(), {
    accessories,
    unregistered,
    hap,
    user: { storagePath: () => storage },
    platformAccessory: FakePlatformAccessory,
    registerPlatformAccessories: (_plugin, _platform, added) =>
      accessories.push(...added),
    unregisterPlatformAccessories: (_plugin, _platform, removed) =>
      unregistered.push(...removed),
  });
};

/** Starts the platform the way Homebridge does. */
async function startPlatform(
  config = {},
  device = {},
  cached = [],
  api = fakeApi(),
) {
  const { accessories, unregistered } = api;
  const logs = [];
  const log = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((level) => [
      level,
      (...args) => logs.push(`${level}: ${args.join(" ")}`),
    ]),
  );
  const platform = new BlueAirPlatform(
    log,
    {
      username: "user@example.com",
      password: "password",
      region: "USA",
      accountUuid: "account",
      devices: [
        { ...defaultDeviceConfig, id: "device", name: "Bedroom", ...device },
      ],
      ...config,
    },
    api,
  );
  for (const accessory of cached) {
    platform.configureAccessory(accessory);
  }
  api.emit("didFinishLaunching");
  await flush();
  return {
    platform,
    logs,
    accessories,
    unregistered,
    accessory: cached[0] ?? accessories[0],
  };
}

/**
 * Starts the platform on a mocked clock, with a cloud that reports one device
 * in the given states.
 */
async function setup(t, states, options = {}) {
  const { sensors = {}, config, device, cached } = options;
  const { deviceInfo, configuration, telemetry } = options;
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: { ...states } });
  Object.assign(cloud, { sensors, deviceInfo, configuration, telemetry });
  const started = await startPlatform(config, device, cached);
  const poll = async (changes = {}) => {
    Object.assign(cloud.states, changes.states);
    Object.assign(cloud.sensors, changes.sensors);
    await started.platform.getValidDevicesStatus();
    await flush();
  };
  return { cloud, poll, ...started };
}

module.exports = {
  hap,
  flush,
  advance,
  get,
  record,
  fakeCloud,
  fakeApi,
  storage,
  startPlatform,
  setup,
  useFakeClock,
};
