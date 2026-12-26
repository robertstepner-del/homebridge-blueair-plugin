const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  advance,
  fakeCloud,
  setup,
  startPlatform,
  useFakeClock,
} = require("./helpers.cjs");

const MINUTE = 60 * 1000;
const STATES = { standby: false, fanspeed: 11, childlock: false };

const limit = (retryAfter, status = 429) => ({
  status,
  headers: { "Retry-After": retryAfter },
});

test("no call goes out before the time that Blueair asks for", async (t) => {
  for (const status of [229, 429]) {
    for (const [name, retryAfter] of [
      ["seconds", () => "1200"],
      ["date", () => new Date(Date.now() + 20 * MINUTE).toUTCString()],
    ]) {
      await t.test(`${status} with ${name}`, async (t) => {
        const { cloud, platform, logs } = await setup(t, STATES);
        cloud.refuse = limit(retryAfter(), status);
        await platform.getValidDevicesStatus();
        cloud.refuse = undefined;
        cloud.calls.length = 0;

        // A change from the Home app fails at once
        const [device] = platform.devices;
        assert.equal(await device.setState("childlock", true), false);
        assert.match(
          logs.find((line) => line.startsWith("error")),
          /accepts calls again in \d+ seconds/,
        );
        await advance(t, 19 * MINUTE, 5000);
        assert.equal(cloud.calls.length, 0);

        await advance(t, 2 * MINUTE, 5000);
        assert.equal(cloud.count("/r/initial"), 1);
        assert.equal(await device.setState("childlock", true), true);
      });
    }
  }
});

test("a short or unusable wait does not replace the plugin's own", async (t) => {
  for (const retryAfter of ["1", "0", "-5", "soon"]) {
    await t.test(retryAfter, async (t) => {
      const { cloud, platform } = await setup(t, STATES);
      cloud.refuse = limit(retryAfter);
      await platform.getValidDevicesStatus();
      cloud.refuse = undefined;
      cloud.calls.length = 0;
      // Two polling intervals of 120 seconds
      await advance(t, 230 * 1000, 5000);
      assert.equal(cloud.count("/r/initial"), 0);
      await advance(t, 20 * 1000, 5000);
      assert.equal(cloud.count("/r/initial"), 1);
    });
  }
});

test("a wait of days is cut to an hour", async (t) => {
  const { cloud, platform } = await setup(t, STATES);
  cloud.refuse = limit("9000000");
  await platform.getValidDevicesStatus();
  cloud.refuse = undefined;
  cloud.calls.length = 0;
  await advance(t, 59 * MINUTE, 10000);
  assert.equal(cloud.calls.length, 0);
  await advance(t, 2 * MINUTE, 10000);
  assert.equal(cloud.count("/r/initial"), 1);
});

test("a limit on a change also holds the next status back", async (t) => {
  const { cloud, platform } = await setup(t, STATES);
  cloud.refuse = limit("900");
  assert.equal(await platform.devices[0].setState("childlock", true), false);
  cloud.refuse = undefined;
  cloud.calls.length = 0;
  await advance(t, 14 * MINUTE, 5000);
  assert.equal(cloud.calls.length, 0);
  await advance(t, 4 * MINUTE, 5000);
  assert.ok(cloud.count("/r/initial") >= 1);
});

test("a limit at the login service is waited out too", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: STATES });
  const { fetch } = globalThis;
  let logins = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (!url.includes("/accounts.login") || ++logins > 1) {
      return fetch(url, options);
    }
    return new Response("busy", limit("1800"));
  });
  const { platform } = await startPlatform();
  await advance(t, 29 * MINUTE, 5000);
  assert.equal(logins, 1);
  assert.equal(cloud.calls.length, 0);
  await advance(t, 2 * MINUTE, 5000);
  assert.equal(logins, 2);
  assert.equal(platform.devices.length, 1);
});

test("a limit in the reply of the login service is not a wrong password", async (t) => {
  for (const [name, login] of [
    ["code", { errorCode: 403048, errorMessage: "API Limit Reached" }],
    ["status", { errorCode: 400000, statusCode: 429 }],
    ["wording", { errorCode: 400000, errorMessage: "API Rate limit reached" }],
  ]) {
    await t.test(name, async (t) => {
      useFakeClock(t);
      const cloud = fakeCloud(t, { states: STATES, login });
      const { logs, platform } = await startPlatform();
      const error = logs.find((line) => /^(error|warn)/.test(line));
      assert.match(error, /rate limit/);
      assert.doesNotMatch(error, /password/);
      cloud.login = {};
      // Two polling intervals, not the 30 minutes after a rejection
      await advance(t, 5 * MINUTE, 5000);
      assert.equal(platform.devices.length, 1);
    });
  }
});

test("a limit on logins leaves a valid login in use", async (t) => {
  const { cloud, platform } = await setup(t, STATES);
  const { fetch } = globalThis;
  t.mock.method(globalThis, "fetch", (url, options) =>
    url.includes("/accounts.login")
      ? Promise.resolve(new Response("busy", limit("1800")))
      : fetch(url, options),
  );
  await assert.rejects(platform.blueAirApi.login(), /rate limit/);
  cloud.calls.length = 0;
  assert.equal(await platform.devices[0].setState("childlock", true), true);
  assert.deepEqual(cloud.writes(), [["childlock", true]]);
  await assert.rejects(platform.blueAirApi.login(), /accepts calls again/);
});

test("calls that wait in line do not go out after a limit", async (t) => {
  const { cloud, platform } = await setup(t, STATES);
  cloud.refuse = limit("900");
  cloud.calls.length = 0;
  const { blueAirApi } = platform;
  await Promise.allSettled(
    [1, 2, 3].map((v) => blueAirApi.setDeviceStatus("device", "fanspeed", v)),
  );
  assert.equal(cloud.calls.length, 1);
});
