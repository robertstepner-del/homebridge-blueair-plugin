const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { createServer } = require("node:http");
const { performance } = require("node:perf_hooks");
const { connect } = require("mqtt");
const { test } = require("node:test");
const Api = require("../dist/api/BlueAirAwsApi").default;
const { Region } = require("../dist/utils");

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

function setup(t, open) {
  const warnings = [];
  const restored = [];
  const logger = {
    debug() {},
    warn: (...args) => warnings.push(args),
    info: (...args) => restored.push(args),
  };
  const api = new Api("", "", Region.US, logger, Region.US, {
    isNeeded: (_, state) => "HumidityTarget" in state,
    onSample() {},
  });
  const feed = api.humidityFeed;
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
  return { api, feed, poll, sensors, warnings, restored };
}

test("supplies missing humidifier humidity without changing target or REST readings", async (t) => {
  const client = mockClient();
  const subscribe = t.mock.method(client, "subscribe");
  const { poll, sensors } = setup(t, () => client);
  assert.equal((await poll())[0].sensorData.humidity, undefined);
  client.emit("connect");
  assert.deepEqual(subscribe.mock.calls[0].arguments[0], ["d/humidifier/s/5s"]);
  for (const [id, value, retain] of [
    ["purifier", 20, false],
    ["humidifier", 30, true],
    ["humidifier", 101, false],
    ["humidifier", 47, false],
  ]) {
    sample(client, id, value, retain);
  }
  const [humidifier, purifier] = await poll();
  assert.equal(humidifier.sensorData.humidity, 47);
  assert.equal(humidifier.state.HumidityTarget, 55);
  assert.equal(purifier.sensorData.humidity, undefined);
  sensors.push({ n: "h", v: 52 });
  assert.equal((await poll())[0].sensorData.humidity, 52);
});

const warning = ["MQTT humidity feed unavailable. REST polling continues."];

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
  assert.deepEqual(restored, [["MQTT humidity feed restored."]]);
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

test("removing and re-adding one device preserves only the other sample", (t) => {
  let client;
  const { feed, warnings } = setup(t, () => {
    client = mockClient();
    return client;
  });
  feed.watch(["a", "b"]);
  const old = client;
  sample(old, "a", 40);
  sample(old, "b", 50);
  feed.watch(["a"]);
  assert.equal(feed.read("a"), 40);
  assert.equal(feed.read("b"), undefined);
  feed.watch(["a", "b"]);
  sample(old, "a", 90);
  sample(old, "b", 91);
  assert.equal(feed.read("a"), 40);
  assert.equal(feed.read("b"), undefined);
  sample(client, "b", 51);
  assert.equal(feed.read("b"), 51);
  feed.close();
  sample(client, "a", 92);
  assert.equal(feed.read("a"), undefined);
  assert.equal(feed.read("b"), undefined);
  assert.deepEqual(warnings, []);
});

test("reauthentication keeps the original 120-second sample deadline", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const first = mockClient();
  const next = mockClient();
  const clients = [first, next];
  const { feed, warnings } = setup(t, () => clients.shift());
  feed.watch(["a"]);
  sample(first, "a", 45);
  now = 119_999;
  feed.setAuth({ ...login, "ba_X-Amz-CustomAuthorizer-Token": "renewed" });
  feed.watch(["a"]);
  sample(first, "a", 91);
  assert.equal(feed.read("a"), 45);
  now = 120_000;
  assert.equal(feed.read("a"), undefined);
  sample(next, "a", 46);
  assert.equal(feed.read("a"), 46);
  assert.deepEqual(warnings, []);
});

test("write-triggered reauthentication resumes humidity before a failed status poll", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const api = new Api(
    "",
    "",
    Region.US,
    { debug() {}, warn: assert.fail },
    Region.US,
    { isNeeded: () => true, onSample() {} },
  );
  t.after(() => api.close());
  const feed = api.humidityFeed;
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

  now = 119_999;
  await api.setDeviceStatus("a", "standby", false);
  assert.equal(end.mock.callCount(), 1);
  assert.equal(open.mock.callCount(), 2);
  assert.equal(
    open.mock.calls[1].arguments[1].wsOptions.headers[token],
    "renewed",
  );
  next.emit("connect");
  assert.deepEqual(subscribe.mock.calls[0].arguments[0], ["d/a/s/5s"]);
  await assert.rejects(
    api.getDeviceStatus("account", ["a"]),
    /status unavailable/,
  );
  sample(first, "a", 91);
  assert.equal(feed.read("a"), 45);
  now = 120_000;
  assert.equal(feed.read("a"), undefined);
  sample(next, "a", 46);
  assert.equal(feed.read("a"), 46);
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
  callbacks.shift()(null, [{ qos: 128 }]);
  assert.deepEqual(warnings, [warning]);
  t.mock.timers.tick(60_000);
  callbacks.shift()(null, [{ qos: 0 }]);
  t.mock.timers.tick(60_000);
  t.mock.timers.tick(10_000);
  // One accepted subscription with no reading does not end the outage.
  assert.deepEqual(warnings, [warning]);
  client.emit("connect");
  callbacks.shift()(null, [{ qos: 0 }]); // expired attempt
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

test("a subscribed feed that sends no humidity is reported", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const client = mockClient();
  const { feed, warnings, restored } = setup(t, () => client);
  feed.watch(["a", "b"]);
  client.emit("connect");
  sample(client, "a", 40); // one of two devices is not enough
  for (const at of [60_000, 119_999]) {
    t.mock.timers.tick(at - now);
    now = at;
  }
  assert.deepEqual(warnings, []);
  now = 120_000;
  t.mock.timers.tick(60_001);
  assert.deepEqual(warnings, [warning]);
  sample(client, "a", 41);
  assert.deepEqual(restored, []);
  sample(client, "b", 50);
  assert.equal(restored.length, 1);
});

test("repeated refusals ask for a new login at most once an hour", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const client = mockClient();
  const { api, feed } = setup(t, () => client);
  api.last_login = 1;
  let asked = 0;
  const reset = feed.onAuthStale;
  feed.onAuthStale = () => {
    asked++;
    reset();
  };
  feed.watch(["a"]);
  client.emit("close");
  client.emit("close");
  assert.equal(asked, 0);
  client.emit("close");
  assert.equal(asked, 1);
  assert.equal(api.last_login, 0); // the next API call logs in again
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
    return {
      status: reply.status,
      statusText: "x",
      text: async () => JSON.stringify(reply.body),
    };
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
  const feed = aws.humidityFeed;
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
  sensors.push({ n: "h", v: 53 });
  await platform.getValidDevicesStatus();
  await new Promise(setImmediate);
  sample(client, "a", 99);
  await check(53);
  clearTimeout(platform.polling);
  now += 120_000;
  t.mock.timers.tick(120_000);
  await check(53); // old MQTT timer cannot erase the REST reading
});
