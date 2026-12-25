const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  advance,
  fakeCloud,
  flush,
  startPlatform,
  useFakeClock,
} = require("./helpers.cjs");

const MINUTE = 60 * 1000;
const WRONG_PASSWORD = {
  errorCode: 403042,
  errorMessage: "Invalid LoginID",
  sessionInfo: undefined,
};

test("a rejected login waits 30 minutes, then longer each time", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t, { login: WRONG_PASSWORD });
  const { logs } = await startPlatform();
  assert.equal(cloud.count("/accounts.login"), 1);
  assert.ok(logs.some((line) => /Invalid LoginID.*in 1800 seconds/.test(line)));

  await advance(t, 29 * MINUTE, 5000);
  assert.equal(cloud.count("/accounts.login"), 1);
  await advance(t, 2 * MINUTE, 5000);
  assert.equal(cloud.count("/accounts.login"), 2);
  await advance(t, 58 * MINUTE, 5000);
  assert.equal(cloud.count("/accounts.login"), 2);
  await advance(t, 2 * MINUTE, 5000);
  assert.equal(cloud.count("/accounts.login"), 3);
});

test("the plugin starts by itself once the login is accepted", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t, {
    login: WRONG_PASSWORD,
    states: { standby: false, fanspeed: 11 },
  });
  const { platform } = await startPlatform();
  assert.equal(platform.devices.length, 0);

  cloud.login = {};
  await advance(t, 31 * MINUTE, 5000);
  assert.equal(platform.devices.length, 1);
});

test("Home app changes do not log in again after a rejection", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: { standby: false, fanspeed: 11 } });
  const { platform } = await startPlatform();
  const [device] = platform.devices;

  cloud.login = WRONG_PASSWORD;
  platform.blueAirApi.last_login = 0; // the token has expired
  const before = cloud.count("/accounts.login");
  for (let i = 0; i < 5; i++) {
    assert.equal(await device.setState("standby", true), false);
  }
  assert.equal(cloud.count("/accounts.login"), before + 1);
  assert.equal(device.state.standby, false);
});

test("calls made at the same time share one login", async (t) => {
  const cloud = fakeCloud(t);
  const { platform } = await startPlatform();
  platform.polling && clearTimeout(platform.polling);
  platform.blueAirApi.last_login = 0;
  const before = cloud.count("/accounts.login");
  await Promise.all([
    platform.blueAirApi.checkTokenExpiration(),
    platform.blueAirApi.checkTokenExpiration(),
  ]);
  assert.equal(cloud.count("/accounts.login"), before + 1);
});

test("startup keeps retrying when the network is down", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: { standby: false, fanspeed: 11 } });
  cloud.online = false;
  const { platform } = await startPlatform();
  await advance(t, 5 * MINUTE);
  assert.equal(platform.devices.length, 0);

  cloud.online = true;
  await advance(t, 6 * MINUTE);
  assert.equal(platform.devices.length, 1);

  const before = cloud.count("/r/initial");
  await advance(t, 5 * MINUTE);
  const polls = cloud.count("/r/initial") - before;
  assert.ok(polls >= 2 && polls <= 3, `${polls} polls in 5 minutes`);
  await flush();
});

test("an incomplete account is not reported as a wrong password", async (t) => {
  useFakeClock(t);
  fakeCloud(t, {
    login: { errorCode: 206001, errorMessage: "Account Pending Registration" },
  });
  const { logs } = await startPlatform();
  const [error] = logs.filter((line) => line.startsWith("error"));
  assert.match(error, /The password is not the problem.*set your name/);
});

test("a refused call is not repeated, a failed one is", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: { standby: false, fanspeed: 11 } });
  const { platform } = await startPlatform();
  for (const [status, calls] of [
    [403, 1],
    [500, 4],
  ]) {
    cloud.refuse = { status };
    cloud.calls.length = 0;
    const call = assert.rejects(platform.blueAirApi.getDevices());
    await advance(t, 10 * 1000, 500);
    await call;
    assert.equal(cloud.count("/registered-devices"), calls);
  }
});

test("a call without an answer is not sent again", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: { standby: false, fanspeed: 11 } });
  const { platform } = await startPlatform();
  cloud.calls.length = 0;
  t.mock.method(globalThis, "fetch", async () => {
    cloud.calls.push({ path: "" });
    throw new DOMException("too slow", "TimeoutError");
  });
  await assert.rejects(
    platform.blueAirApi.setDeviceStatus("device", "standby", true),
    /did not answer within 20 seconds/,
  );
  assert.equal(cloud.calls.length, 1);
});

test("a login without a good answer sends the password once", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t);
  for (const reply of [
    () => Response.json({ errorCode: 500001, errorMessage: "Server Error" }),
    () => new Response("busy", { status: 503 }),
    () => new Response("<html>"),
    () => Promise.reject(new TypeError("fetch failed")),
  ]) {
    let logins = 0;
    t.mock.method(globalThis, "fetch", () => {
      logins++;
      return reply();
    });
    const { platform } = await startPlatform();
    await advance(t, 9000, 500);
    clearTimeout(platform.polling);
    assert.equal(logins, 1);
  }
  assert.equal(cloud.calls.length, 0);
});

test("a change that is answered with a bare word is done", async (t) => {
  useFakeClock(t);
  const cloud = fakeCloud(t, { states: { standby: false, fanspeed: 11 } });
  const { platform } = await startPlatform();
  let writes = 0;
  t.mock.method(globalThis, "fetch", async () => {
    writes++;
    return new Response("Success");
  });
  assert.equal(await platform.devices[0].setState("standby", true), true);
  assert.equal(writes, 1);
  assert.equal(cloud.writes().length, 0);
});
