const assert = require("node:assert/strict");
const { test } = require("node:test");
const { fakeCloud, startPlatform } = require("./helpers.cjs");
const Api = require("../dist/api/BlueAirAwsApi").default;

const US_CLOUD = "on1keymlmh.execute-api.us-east-2.amazonaws.com";
const EU_CLOUD = "hkgmr8v960.execute-api.eu-west-1.amazonaws.com";
const states = { standby: false, fanspeed: 11 };

const hostsOf = (cloud) => [...new Set(cloud.calls.map(({ host }) => host))];

async function start(t, config) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return startPlatform(config);
}

test("the device region only changes where devices are controlled", async (t) => {
  const cloud = fakeCloud(t, { states });
  const { platform } = await start(t, {
    region: "USA",
    cloudRegion: "Default (all other regions)",
  });
  await platform.devices[0].setState("standby", true);
  assert.deepEqual(hostsOf(cloud), ["accounts.us1.gigya.com", EU_CLOUD]);
  assert.deepEqual(cloud.writes(), [["standby", true]]);
});

for (const cloudRegion of [undefined, ""]) {
  test(`device region ${JSON.stringify(cloudRegion)} follows the login region`, async (t) => {
    const cloud = fakeCloud(t, { states });
    await start(t, { region: "USA", cloudRegion });
    assert.deepEqual(hostsOf(cloud), ["accounts.us1.gigya.com", US_CLOUD]);
  });
}

test("polling uses the user id and id token from the login", async (t) => {
  const cloud = fakeCloud(t, { states, username: "user-id" });
  await start(t);
  const poll = cloud.calls.find(({ path }) => path.endsWith("/r/initial"));
  assert.equal(poll.path, "/prod/c/user-id/r/initial");
  assert.equal(poll.options.headers.idtoken, "id-token");
});

test("polling falls back to the account id", async (t) => {
  const cloud = fakeCloud(t, { states, username: "" });
  await start(t);
  assert.equal(cloud.count("/prod/c/account/r/initial"), 1);
});

test("China has its own hosts", async (t) => {
  const cloud = fakeCloud(t, { states });
  await start(t, { region: "China" });
  assert.deepEqual(hostsOf(cloud), [
    "accounts.cn1.sapcdm.cn",
    "ftbkyp79si.execute-api.cn-north-1.amazonaws.com.cn",
  ]);
});

const REJECTED = { errorCode: 403042, errorMessage: "Invalid LoginID" };
const LOCKED = { errorCode: 403120, errorMessage: "Account locked" };
const OK = {};

/** Searches with a login reply for each region: USA, Europe, Australia. */
async function findRegion(t, logins, devices = {}) {
  const cloud = fakeCloud(t, { states });
  const cloudFetch = globalThis.fetch;
  const regions = ["us1", "eu1", "au1"];
  let region;
  t.mock.method(globalThis, "fetch", async (address, options) => {
    const { host, pathname } = new URL(address);
    if (pathname === "/accounts.login") {
      region = regions.indexOf(host.split(".")[1]);
      cloud.login = logins[region];
    }
    return pathname.endsWith("/registered-devices")
      ? devices[region] ??
          Response.json({ devices: [{ name: "account", uuid: "device" }] })
      : cloudFetch(address, options);
  });
  const logger = { debug() {}, warn() {} };
  const search = Api.findRegion("user@example.com", "password", logger);
  const result = await search.catch((error) => error);
  return { result, logins: cloud.count("/accounts.login") };
}

test("the search finds the region that has the devices", async (t) => {
  const none = () => Response.json({ devices: [] });
  const refused = () => new Response("{}", { status: 403 });
  for (const [logins, devices, region, count] of [
    [[OK], {}, "USA", 1],
    [[REJECTED, OK], {}, "Default (all other regions)", 2],
    [[OK, OK], { 0: none() }, "Default (all other regions)", 2],
    [[OK, REJECTED, OK], { 0: refused() }, "Australia", 3],
  ]) {
    await t.test(`${region} after ${count} logins`, async (t) => {
      const found = await findRegion(t, logins, devices);
      assert.equal(found.result.region, region);
      assert.equal(found.result.devices[0].uuid, "device");
      assert.equal(found.logins, count);
    });
  }
});

test("a search that finds nothing logs in once in each region", async (t) => {
  const { result, logins } = await findRegion(t, Array(3).fill(REJECTED));
  assert.match(result.message, /do not know this username and password/);
  assert.equal(logins, 3);
});

test("the search stops at a locked account", async (t) => {
  const { result, logins } = await findRegion(t, [LOCKED, OK, OK]);
  assert.match(result.message, /Account locked/);
  assert.equal(logins, 1);
});
