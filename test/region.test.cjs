const assert = require("node:assert/strict");
const { test } = require("node:test");
const { fakeCloud, startPlatform } = require("./helpers.cjs");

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
