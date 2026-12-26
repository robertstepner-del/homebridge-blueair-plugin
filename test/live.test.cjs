const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { createServer } = require("node:http");
const { performance } = require("node:perf_hooks");
const { connect } = require("mqtt");
const { test } = require("node:test");
const Api = require("../dist/api/BlueAirAwsApi").default;
const { Region } = require("../dist/utils");
const helpers = require("./helpers.cjs");

const login = Object.fromEntries(
  ["Name", "Signature", "Token"].map((part) => [
    `ba_X-Amz-CustomAuthorizer-${part}`,
    "mock",
  ]),
);

function sample(client, id, value, retain = false) {
  client.emit(
    "message",
    `d/${id}/s/5s`,
    Buffer.from(JSON.stringify([{ n: "h", v: value }])),
    { retain },
  );
}

function mockClient() {
  return Object.assign(new EventEmitter(), {
    connected: true,
    subscribe(topics, callback) {
      callback(
        null,
        topics.map((topic) => ({ topic, qos: 0 })),
      );
    },
    end() {
      this.emit("close");
    },
  });
}

const stateTopic = (id) => `$aws/things/${id}/shadow/update/documents`;

function setup(t, open) {
  const warnings = [];
  const restored = [];
  const readings = [];
  const states = [];
  const logger = {
    debug() {},
    warn: (...args) => warnings.push(args),
    info: (...args) => restored.push(args),
  };
  const api = new Api("", "", Region.US, logger, Region.US, {
    onReadings: (id, values) => readings.push([id, values]),
    onStates: (id, values) => states.push([id, values]),
  });
  const feed = api.liveFeed;
  t.mock.method(feed, "open", open);
  t.after(() => api.close());
  feed.setAuth(login);
  api.checkTokenExpiration = async () => {};
  const sensors = [];
  api.apiCall = async () => ({
    deviceInfo: [
      {
        id: "humidifier",
        configuration: { di: { name: "Living Room" } },
        states: [{ n: "HumidityTarget", v: 55 }],
        sensordata: sensors,
      },
      {
        id: "purifier",
        configuration: { di: { name: "Other" } },
        states: [],
        sensordata: [],
      },
    ],
  });
  const poll = () => api.getDeviceStatus("account", ["humidifier", "purifier"]);
  return { api, feed, poll, sensors, warnings, restored, readings, states };
}

test("readings and states of every device are passed on", async (t) => {
  const client = mockClient();
  const subscribe = t.mock.method(client, "subscribe");
  let options;
  const { poll, readings, states } = setup(t, (_, given) => {
    options = given;
    return client;
  });
  await poll();
  client.emit("connect");
  assert.deepEqual(subscribe.mock.calls[0].arguments[0], [
    "d/humidifier/s/5s",
    "d/purifier/s/5s",
    stateTopic("humidifier"),
    stateTopic("purifier"),
  ]);
  // AWS IoT takes eight topics in one request at most
  assert.equal(options.subscribeBatchSize, 8);

  const send = (topic, message, retain = false) =>
    client.emit("message", topic, Buffer.from(message), { retain });
  send(
    "d/purifier/s/5s",
    JSON.stringify([
      { n: "pm2_5", v: 3 },
      { n: "t", v: "21.5" },
      { n: "tVOC", v: null },
      { n: "pm10", v: "none" },
      { n: "fsp0", v: 11 },
      { n: "rssi", v: -24 },
      null,
    ]),
  );
  send(
    stateTopic("humidifier"),
    JSON.stringify({ current: { state: { reported: { standby: true } } } }),
  );
  for (const [topic, message, retain] of [
    ["d/other/s/5s", '[{"n":"h","v":40}]'],
    ["d/humidifier/s/5s", '[{"n":"h","v":40}]', true],
    ["d/humidifier/s/5s", "{}"],
    ["d/humidifier/s/5s", "not json"],
    [stateTopic("humidifier"), "null"],
    [stateTopic("humidifier"), "{}"],
    [stateTopic("humidifier"), '{"current":{"state":{"desired":{"a":1}}}}'],
  ]) {
    send(topic, message, retain);
  }
  assert.deepEqual(readings, [["purifier", { pm2_5: 3, temperature: 21.5 }]]);
  assert.deepEqual(states, [["humidifier", { standby: true }]]);
});

const warning = ["Live updates are not available. Polling continues."];

test(
  "a rejected WebSocket upgrade warns once and REST still works",
  { timeout: 5000 },
  async (t) => {
    const server = createServer();
    let rejected = false;
    server.on("upgrade", (_, socket) => {
      rejected = true;
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    });
    server.listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");

    let closed;
    const { poll, sensors, warnings } = setup(t, (_, options) => {
      const url = `ws://127.0.0.1:${server.address().port}/mqtt?token=private`;
      const client = connect(url, { ...options, reconnectPeriod: 0 });
      closed = new Promise((resolve) => client.once("close", resolve));
      return client;
    });
    assert.equal((await poll())[0].state.HumidityTarget, 55);
    await closed;
    assert.equal(rejected, true);
    assert.deepEqual(warnings, [warning]);
    sensors.push({ n: "h", v: 49 });
    assert.equal((await poll())[0].sensorData.humidity, 49);
  },
);

test("setup and client failures warn once until a reading arrives", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const client = mockClient();
  const error = new Error("wss://example.invalid/?token=private");
  let fail = true;
  const { poll, warnings, restored, feed } = setup(t, () => {
    if (fail) throw error;
    return client;
  });
  assert.equal((await poll())[0].state.HumidityTarget, 55);
  await poll();
  assert.deepEqual(warnings, [warning]);
  fail = false;
  await poll();
  client.emit("close");
  assert.deepEqual(warnings, [warning]);
  // Subscribing again is not a recovery: the same outage stays one warning.
  client.emit("connect");
  client.emit("error", error);
  client.emit("close");
  assert.deepEqual(warnings, [warning]);
  assert.deepEqual(restored, []);
  client.emit("connect");
  sample(client, "humidifier", 47);
  assert.deepEqual(restored, [["Live updates are back."]]);
  // A drop while the reading is still fresh is not reported.
  client.emit("error", error);
  client.emit("close");
  assert.deepEqual(warnings, [warning]);
  now = 120_000;
  client.emit("close");
  assert.deepEqual(warnings, [warning, warning]);
  client.emit("connect");
  feed.close();
  assert.equal(warnings.length, 2);
});

test("a new device joins the feed, and a missing one stays in it", (t) => {
  const clients = [];
  const { feed, readings } = setup(t, () => {
    clients.push(mockClient());
    return clients.at(-1);
  });
  feed.watch(["a"]);
  feed.watch(["a", "b", "not/an+id"]);
  feed.watch(["b"]);
  feed.watch([]);
  assert.equal(clients.length, 2);
  sample(clients[0], "a", 40); // replaced
  sample(clients[1], "a", 41);
  sample(clients[1], "b", 51);
  feed.close();
  sample(clients[1], "a", 92);
  assert.deepEqual(readings, [
    ["a", { humidity: 41 }],
    ["b", { humidity: 51 }],
  ]);
});

test("write-triggered reauthentication resumes the feed before a failed status poll", async (t) => {
  const readings = [];
  const api = new Api(
    "",
    "",
    Region.US,
    { debug() {}, warn: assert.fail },
    Region.US,
    {
      onReadings: (_, values) => readings.push(values.humidity),
      onStates() {},
    },
  );
  t.after(() => api.close());
  const feed = api.liveFeed;
  const first = mockClient();
  const next = mockClient();
  const end = t.mock.method(first, "end");
  const subscribe = t.mock.method(next, "subscribe");
  const clients = [first, next];
  const open = t.mock.method(feed, "open", () => clients.shift());
  feed.setAuth(login);
  feed.watch(["a"]);
  sample(first, "a", 45);

  api.gigyaApi.getGigyaSession = async () => ({
    token: "mock",
    secret: "mock",
  });
  api.gigyaApi.getGigyaJWT = async () => ({ jwt: "mock" });
  const token = "X-Amz-CustomAuthorizer-Token";
  api.apiCall = async (path) => {
    if (path === "/login") {
      return { ...login, access_token: "mock", [`ba_${token}`]: "renewed" };
    }
    if (path === "/account/r/initial") throw new Error("status unavailable");
    assert.equal(path, "/a/a/standby");
    return {};
  };

  await api.setDeviceStatus("a", "standby", false);
  assert.equal(end.mock.callCount(), 1);
  assert.equal(open.mock.callCount(), 2);
  assert.equal(
    open.mock.calls[1].arguments[1].wsOptions.headers[token],
    "renewed",
  );
  next.emit("connect");
  assert.equal(subscribe.mock.callCount(), 1);
  await assert.rejects(
    api.getDeviceStatus("account", ["a"]),
    /status unavailable/,
  );
  sample(first, "a", 91);
  sample(next, "a", 46);
  assert.deepEqual(readings, [45, 46]);
});

test("SUBACK refusal, missed acknowledgement and recovery are bounded", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const client = mockClient();
  const { feed, warnings, restored } = setup(t, () => client);
  const callbacks = [];
  client.subscribe = (_, cb) => callbacks.push(cb);
  client.stream = { destroy: () => client.emit("close") };
  feed.watch(["a"]);
  client.emit("connect");
  callbacks.shift()(new Error("private"));
  t.mock.timers.tick(60_000);
  callbacks.shift()(null, [{ qos: 0 }, { qos: 128 }]);
  assert.deepEqual(warnings, [warning]);
  t.mock.timers.tick(60_000);
  callbacks.shift()(null, [{ qos: 0 }, { qos: 0 }]);
  t.mock.timers.tick(60_000);
  t.mock.timers.tick(10_000);
  // One accepted subscription with no reading does not end the outage.
  assert.deepEqual(warnings, [warning]);
  client.emit("connect");
  callbacks.shift()(null, [{ qos: 0 }, { qos: 0 }]); // expired attempt
  callbacks.shift()(new Error("private"));
  assert.equal(warnings.length, 1);
  sample(client, "a", 43);
  assert.equal(restored.length, 1);
  client.emit("close");
  assert.deepEqual(warnings, [warning]);
  now = 120_000;
  client.emit("close");
  assert.deepEqual(warnings, [warning, warning]);
});

test("a feed that drops after every subscription warns once", (t) => {
  const client = mockClient();
  const { feed, warnings } = setup(t, () => client);
  feed.watch(["a"]);
  for (let i = 0; i < 8; i++) {
    client.emit("connect"); // the mock acknowledges the subscription
    client.emit("close");
  }
  assert.deepEqual(warnings, [warning]);
});

test("a subscribed feed that stays silent is reported", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const client = mockClient();
  const { feed, warnings, restored } = setup(t, () => client);
  const wait = (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  feed.watch(["a", "b"]);
  client.emit("connect");
  wait(60_000);
  assert.deepEqual(warnings, []);
  wait(60_000);
  assert.deepEqual(warnings, [warning]);
  sample(client, "a", 41);
  assert.equal(restored.length, 1);
  // A device that is unplugged says nothing about the feed
  for (let i = 0; i < 5; i++) {
    wait(60_000);
    sample(client, "a", 41);
  }
  assert.deepEqual(warnings, [warning]);
});

test("repeated refusals ask for a new login at most once an hour", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const client = mockClient();
  const { api, feed } = setup(t, () => client);
  api.last_login = 1;
  let asked = 0;
  api.login = async () => {
    asked++;
    throw new Error("offline");
  };
  feed.watch(["a"]);
  client.emit("close");
  client.emit("close");
  assert.equal(asked, 0);
  client.emit("close");
  assert.equal(asked, 1);
  assert.equal(api.last_login, 1); // the token works on without a new login
  for (let i = 0; i < 6; i++) client.emit("close");
  assert.equal(asked, 1);
  now = 3_600_000;
  for (let i = 0; i < 3; i++) client.emit("close");
  assert.equal(asked, 2);
  // Readings between drops mean the credentials are fine.
  now *= 2;
  for (let i = 0; i < 6; i++) {
    sample(client, "a", 40);
    client.emit("close");
  }
  assert.equal(asked, 2);
});

test("a throttled login keeps the rate limit wording and hides the body", async (t) => {
  const { api } = setup(t, mockClient);
  delete api.apiCall;
  const calls = [];
  const reply = { status: 429, body: { message: "Too many calls" } };
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    return Response.json(reply.body, { status: reply.status });
  });
  const secret = { message: "too many calls", token: "private" };
  await assert.rejects(api.getAwsAccessToken("jwt"), (error) => {
    assert.match(error.message, /rate limit/);
    assert.doesNotMatch(error.message, /Too many calls|private/);
    return true;
  });
  assert.equal(calls.length, 1); // a rate limit is not retried
  Object.assign(reply, { status: 400, body: secret });
  await assert.rejects(api.getAwsAccessToken("jwt"), (error) => {
    assert.match(error.message, /rate limit/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  Object.assign(reply, { status: 200 });
  await assert.rejects(api.getAwsAccessToken("jwt"), (error) => {
    assert.match(error.message, /rate limit/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
});

// Exercise the real HAP JSON and HTTP status paths without publishing a bridge.
function hapRequest(server, method, ids, data) {
  return new Promise((resolve) => {
    let status;
    server.handleCharacteristics(
      { isAuthenticated: () => true },
      new URL("http://localhost/characteristics?id=" + ids.join(",")),
      { method },
      JSON.stringify(data),
      {
        writeHead(code) {
          status = code;
        },
        end(body) {
          resolve({ status, body: body && JSON.parse(body) });
        },
      },
    );
  });
}

test("Homebridge controls remain usable before, during and after live readings", async (t) => {
  const { HomebridgeAPI } = require("homebridge/lib/api");
  const api = new HomebridgeAPI();
  const { Service: S, Characteristic: C, HAPServer, uuid } = api.hap;
  let Platform;
  api.on("registerPlatform", (name, ctor) => {
    if (name === "BlueairHomebridgePlugin") {
      Platform = ctor;
    }
  });
  require("..")(api);
  const config = {
    username: "mock",
    password: "mock",
    accountUuid: "account",
    region: Region.US,
    devices: [
      {
        id: "a",
        name: "Bedroom",
        model: "DreamWell",
        targetHumidityAttribute: "custom",
      },
    ],
  };
  const log = { info() {}, warn() {}, debug() {}, error: assert.fail };
  const platform = new Platform(log, config, api);
  const cached = new api.platformAccessory("Bedroom", uuid.generate("a"));
  cached
    .addService(S.HumidifierDehumidifier, "Bedroom")
    .getCharacteristic(C.TargetHumidifierDehumidifierState)
    .updateValue(1);
  cached.addService(S.AirPurifier, "Bedroom"); // cached before it was a humidifier
  const tile = cached.addService(S.HumiditySensor, "Humidity", "Humidity");
  tile.getCharacteristic(C.CurrentRelativeHumidity).updateValue(78);
  platform.configureAccessory(cached);
  const aws = platform.blueAirApi;
  const feed = aws.liveFeed;
  const client = mockClient();
  t.mock.method(feed, "open", () => client);
  feed.setAuth(login);
  aws.checkTokenExpiration = async () => {};
  const sensors = [];
  const writes = [];
  aws.apiCall = async (path, data) => {
    if (path !== "/account/r/initial") {
      await new Promise(setImmediate);
      writes.push([path, data]);
      return {};
    }
    return {
      deviceInfo: [
        {
          id: "a",
          configuration: { di: { name: "Bedroom" } },
          states: [
            { n: "standby", vb: false },
            { n: "custom", v: 50 },
          ],
          sensordata: sensors,
        },
      ],
    };
  };
  t.after(() => {
    api.emit("shutdown");
    clearTimeout(platform.polling);
  });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await platform.getInitialDeviceStates();
  const accessory = cached._associatedHAPAccessory;
  const main = cached.getService(S.HumidifierDehumidifier);
  assert.equal(cached.getService(S.AirPurifier), undefined);
  assert.equal(cached.getServiceById(S.HumiditySensor, "Humidity"), tile);
  accessory.aid = 1;
  let iid = 1;
  for (const service of accessory.services) {
    service.iid = iid++;
    for (const c of service.characteristics) c.iid = iid++;
  }
  const server = new HAPServer({});
  server.on(
    "get-characteristics",
    accessory.handleGetCharacteristics.bind(accessory),
  );
  server.on(
    "set-characteristics",
    accessory.handleSetCharacteristics.bind(accessory),
  );
  const fields = [
    C.CurrentRelativeHumidity,
    C.Active,
    C.CurrentHumidifierDehumidifierState,
    C.TargetHumidifierDehumidifierState,
    C.RelativeHumidityHumidifierThreshold,
  ].map((key) => main.getCharacteristic(key));
  fields.push(tile.getCharacteristic(C.CurrentRelativeHumidity));
  const ids = fields.map((c) => "1." + c.iid);
  // A missing reading keeps the last one, as null makes the Home app show
  // "No Response" for the whole accessory.
  async function check(humidity, isCurrent = true) {
    const { status, body } = await hapRequest(server, "GET", ids);
    assert.equal(status, 200);
    const values = fields.map(
      (c) => body.characteristics.find((r) => r.iid === c.iid).value,
    );
    assert.deepEqual(values, [humidity, 1, 2, 1, 50, humidity]);
    assert.equal(tile.getCharacteristic(C.StatusActive).value, isCurrent);
  }
  await check(78, false); // from the cache
  const changes = [];
  fields[0].on("change", ({ oldValue, newValue }) => {
    if (newValue !== oldValue) {
      changes.push(newValue);
    }
  });
  sample(client, "a", 47);
  assert.deepEqual(changes, [47]);
  await check(47);
  now = 90_000;
  t.mock.timers.tick(now);
  await platform.getValidDevicesStatus(); // same cached sample, original timestamp
  clearTimeout(platform.polling); // no more REST polls before expiry
  now = 119_999;
  t.mock.timers.tick(29_999);
  await check(47);
  now++;
  t.mock.timers.tick(1);
  assert.deepEqual(changes, [47]);
  await check(47, false);
  sample(client, "a", 0);
  await check(0);
  now += 120_000;
  t.mock.timers.tick(120_000);
  await check(0, false);
  const write = await hapRequest(server, "PUT", [], {
    characteristics: [{ aid: 1, iid: fields[1].iid, value: 0 }],
  });
  assert.equal(write.status, 204);
  assert.deepEqual(writes, [["/a/a/standby", { n: "standby", vb: true }]]);
  sample(client, "a", 49);
  assert.equal(fields[0].value, 49);
  // The live reading is newer than the one in the status
  sensors.push({ n: "h", v: 53 });
  await platform.getValidDevicesStatus();
  await helpers.flush();
  await check(49);
  now += 120_000;
  t.mock.timers.tick(120_000);
  await platform.getValidDevicesStatus();
  await helpers.flush();
  await check(53);
  clearTimeout(platform.polling);
  now += 120_000;
  t.mock.timers.tick(120_000);
  await check(53); // the status readings have no deadline
});

// The states of a device change between two status requests

const PURIFIER = {
  standby: false,
  automode: false,
  nightmode: false,
  childlock: false,
  fanspeed: 11,
  brightness: 50,
};

/** Starts the platform with a feed that the test drives. */
async function startLive(t, states, options) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const started = await helpers.setup(t, states, options);
  const { platform } = started;
  const client = mockClient();
  const feed = platform.blueAirApi.liveFeed;
  t.mock.method(feed, "open", () => client);
  feed.setAuth(login);
  const send = (topic, message) =>
    client.emit("message", topic, Buffer.from(JSON.stringify(message)), {});
  return {
    ...started,
    device: platform.devices[0],
    pass: (ms) => (now += ms),
    report: (reported) =>
      send(stateTopic("device"), { current: { state: { reported } } }),
    read: (readings) =>
      send(
        "d/device/s/5s",
        Object.entries(readings).map(([n, v]) => ({ n, v })),
      ),
  };
}

test("a change at the device reaches HomeKit without a status request", async (t) => {
  const { accessory, cloud, report } = await startLive(t, PURIFIER);
  const { Service: S, Characteristic: C } = helpers.hap;
  const purifier = accessory.getService(S.AirPurifier);
  const value = (type) => purifier.getCharacteristic(type).value;
  cloud.calls.length = 0;

  report({ ...PURIFIER, fanspeed: 64, childlock: true });
  assert.equal(value(C.RotationSpeed), 100);
  assert.equal(value(C.LockPhysicalControls), 1);
  report({ automode: true });
  assert.equal(value(C.TargetAirPurifierState), 1);
  report({ standby: true });
  assert.equal(value(C.Active), 0);
  assert.equal(cloud.calls.length, 0);
});

test("the feed cannot add states or change their type", async (t) => {
  const { device, report } = await startLive(t, PURIFIER);
  report({ autorh: 50, standby: 1, fanspeed: null, automode: "on", mode: {} });
  assert.deepEqual(device.state, PURIFIER);
});

test("the old value that follows a change is left out", async (t) => {
  const { cloud, device, report, pass } = await startLive(t, PURIFIER);
  const { fetch } = globalThis;
  t.mock.method(globalThis, "fetch", (url, options) => {
    report(PURIFIER); // before the cloud has answered
    return fetch(url, options);
  });
  assert.equal(await device.setState("childlock", true), true);
  report({ ...PURIFIER, brightness: 20 });
  assert.equal(device.state.childlock, true);
  assert.equal(device.state.brightness, 20);
  assert.deepEqual(cloud.writes(), [["childlock", true]]);

  // The new value follows, so the old one after that is a change of its own
  report({ childlock: true });
  await helpers.advance(t, 10_000);
  assert.equal(device.state.childlock, true);
  report({ childlock: false });
  assert.equal(device.state.childlock, false);
});

test("a change that the device undoes shows after a while", async (t) => {
  const { device, report, poll } = await startLive(t, PURIFIER);
  await device.setState("childlock", true);
  report({ childlock: true });
  report({ childlock: false });
  assert.equal(device.state.childlock, true);
  await helpers.advance(t, 10_000);
  assert.equal(device.state.childlock, false);
  await poll({ states: { childlock: true } });
  assert.equal(device.state.childlock, true);
});

test("a value that is new to the plugin shows right after a change", async (t) => {
  const { device, report } = await startLive(t, PURIFIER);
  await device.setState("fanspeed", 64);
  await device.setState("automode", true);
  report({ automode: true, fanspeed: 37 });
  assert.equal(device.state.fanspeed, 37);
});

test("a change without an answer shows once the feed confirms it", async (t) => {
  const { device, report } = await startLive(t, PURIFIER);
  t.mock.method(globalThis, "fetch", async () => {
    report(PURIFIER);
    report({ ...PURIFIER, fanspeed: 64 });
    throw new DOMException("", "TimeoutError");
  });
  assert.equal(await device.setState("fanspeed", 64), false);
  assert.equal(device.state.fanspeed, 64);
  await helpers.advance(t, 10_000);
  assert.equal(device.state.fanspeed, 64);
});

test("a live value replaces an older one that waits behind a change", async (t) => {
  const { device, report } = await startLive(t, PURIFIER);
  const { fetch } = globalThis;
  let answer;
  t.mock.method(globalThis, "fetch", (url, options) =>
    url.endsWith("/standby")
      ? new Promise((resolve) => (answer = () => resolve(fetch(url, options))))
      : fetch(url, options),
  );
  const first = device.setState("brightness", 80);
  const second = device.setState("standby", true);
  await helpers.flush();
  report({ brightness: 20 });
  answer();
  await Promise.all([first, second]);
  assert.equal(device.state.brightness, 20);
});

test("the fan slider stays where it is moved to", async (t) => {
  const { accessory, report } = await startLive(t, PURIFIER);
  const { Service: S, Characteristic: C } = helpers.hap;
  const purifier = accessory.getService(S.AirPurifier);
  const speed = purifier.getCharacteristic(C.RotationSpeed);
  const shown = [];
  speed.on("change", ({ newValue }) => shown.push(newValue));
  await speed.handleSetRequest(100);
  report({ fanspeed: 37 });
  await helpers.advance(t, 2000, 100);
  assert.deepEqual([...new Set(shown)], [100]);

  // A second move while the first one is on its way
  const { fetch } = globalThis;
  let answer;
  t.mock.method(globalThis, "fetch", (url, options) =>
    new Promise((resolve) => (answer = resolve)).then(() =>
      fetch(url, options),
    ),
  );
  await speed.handleSetRequest(50);
  await helpers.advance(t, 600, 100);
  await speed.handleSetRequest(75);
  await helpers.advance(t, 600, 100);
  shown.length = 0;
  report({ fanspeed: 91 });
  globalThis.fetch.mock.restore();
  answer();
  await helpers.advance(t, 1000, 100);
  assert.ok(shown.every((percent) => percent === 75));
  assert.equal(await helpers.get(purifier, C.RotationSpeed), 75);
});

test("a status asked for before a live change does not undo it", async (t) => {
  const { device, report, poll, pass } = await startLive(t, PURIFIER);
  const { fetch } = globalThis;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const response = await fetch(url, options);
    pass(500);
    report({ childlock: true });
    pass(500);
    return response;
  });
  await poll({ states: { brightness: 30 } });
  assert.equal(device.state.childlock, true);
  assert.equal(device.state.brightness, 30);

  // The status can still be behind
  globalThis.fetch.mock.restore();
  await poll();
  assert.equal(device.state.childlock, true);
  pass(10_000);
  await poll();
  assert.equal(device.state.childlock, false);
});

test("live readings go ahead of the status until they stop", async (t) => {
  const { accessory, read, poll, pass } = await startLive(t, PURIFIER, {
    sensors: { pm2_5: 4, t: 20 },
  });
  const { Service: S, Characteristic: C } = helpers.hap;
  const air = accessory.getService(S.AirQualitySensor);
  const temperature = accessory.getService(S.TemperatureSensor);
  const values = () => [
    air.getCharacteristic(C.PM2_5Density).value,
    air.getCharacteristic(C.AirQuality).value,
    temperature.getCharacteristic(C.CurrentTemperature).value,
  ];
  read({ pm2_5: 60, t: 22.5 });
  assert.deepEqual(values(), [60, 4, 22.5]);
  await poll({ sensors: { pm2_5: 5 } });
  assert.deepEqual(values(), [60, 4, 22.5]);
  pass(120_000);
  await poll();
  assert.deepEqual(values(), [5, 1, 20]);
});

test("a sensor that only the feed reports gets its tile", async (t) => {
  const { accessory, read } = await startLive(t, PURIFIER);
  const { Service: S, Characteristic: C } = helpers.hap;
  assert.equal(accessory.getService(S.AirQualitySensor), undefined);
  read({ pm2_5: 3, h: 44 });
  const air = accessory.getService(S.AirQualitySensor);
  assert.equal(await helpers.get(air, C.PM2_5Density), 3);
  const humidity = accessory.getService(S.HumiditySensor);
  assert.equal(await helpers.get(humidity, C.CurrentRelativeHumidity), 44);
});

test("a device that the status leaves out shows its humidity as old", async (t) => {
  const { accessory, cloud, read, poll } = await startLive(t, PURIFIER, {
    sensors: { h: 40 },
  });
  const { Service: S, Characteristic: C } = helpers.hap;
  const tile = accessory.getService(S.HumiditySensor);
  read({ h: 44 });
  cloud.deviceInfo = [];
  await poll();
  assert.equal(await helpers.get(tile, C.StatusActive), false);
  cloud.deviceInfo = undefined;
  await poll();
  assert.equal(await helpers.get(tile, C.StatusActive), true);
  assert.equal(await helpers.get(tile, C.CurrentRelativeHumidity), 40);
});
