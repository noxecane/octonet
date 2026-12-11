import { expect } from "chai";
import IORedis, { Redis } from "ioredis";

import { REDIS_URL } from "../config";
import { faker } from "../fake";
import { RedisStore } from "../../src";
import { sleep } from "../helpers";

let redis: Redis;
let store: RedisStore;

beforeAll(async () => {
  redis = new IORedis(REDIS_URL);
  store = new RedisStore(redis);
});

afterAll(async () => {
  await redis.quit();
});

afterEach(async () => {
  await redis.flushdb();
});

describe("RedisStore#commission", () => {
  it("should give each session a fresh token and keep the key's other sessions", async () => {
    const username = faker.internet.userName();
    const phone = faker.internet.email();
    const browser = faker.internet.email();
    const tokenOne = await store.commission(username, phone, "10s");
    const tokenTwo = await store.commission(username, browser, "10s");

    expect(tokenTwo).to.not.equal(tokenOne);
    expect(await store.peek(tokenOne)).to.equal(phone);
    expect(await store.peek(tokenTwo)).to.equal(browser);
  });

  it("should forget sessions that expired on their own", async () => {
    const key = faker.internet.userName();
    const expired = await store.commission(key, faker.internet.email(), "50ms");

    await sleep(100);
    const live = await store.commission(key, faker.internet.email(), "3s");

    expect(await redis.smembers(`octonet:sessions:${key}`)).to.deep.eq([live]);
    expect(expired).to.not.eq(live);
  });

  it("should keep the index as long as the key's longest session", async () => {
    const key = faker.internet.userName();
    await store.commission(key, faker.internet.email(), "3s");
    await store.commission(key, faker.internet.email(), "100ms");

    expect(await redis.pttl(`octonet:sessions:${key}`)).to.be.greaterThan(2000);
  });
});

describe("RedisStore#peek", () => {
  it("should return a value without destroying the token", async () => {
    const data = faker.internet.email();
    const token = await store.commission(faker.internet.userName(), data, "3s");

    expect(await store.peek(token)).to.equal(data);
    expect(await store.peek(token)).to.equal(data);
  });

  it("should return null after the token expires", async () => {
    const token = await store.commission(faker.internet.userName(), faker.internet.email(), "100ms");

    await sleep(110);
    const val = await store.peek(token);

    expect(val).to.be.null;
  });
});

describe("RedisStore#extend", () => {
  it("should change the lifetime of a token", async () => {
    const data = faker.internet.email();
    const token = await store.commission(faker.internet.userName(), data, "300ms");
    const oldTTL = await redis.pttl(token);

    const fromExtraction = await store.extend(token, "200ms");
    const newTTL = await redis.pttl(token);

    expect(fromExtraction).to.equal(data);
    expect(newTTL).to.not.eq(oldTTL);
    expect(newTTL).to.lessThanOrEqual(200);
  });

  it("should keep an extended token revocable by key", async () => {
    const key = faker.internet.userName();
    const token = await store.commission(key, faker.internet.email(), "100ms");

    await store.extend(token, "3s");
    await sleep(150);
    await store.revoke(key);

    expect(await store.peek(token)).to.be.null;
  });
});

describe("RedisStore#reset", () => {
  it("should reset data a token represents", async () => {
    const data = faker.internet.email();
    const key = faker.internet.userName();
    const token = await store.commission(key, data, "100ms");
    const newData = faker.internet.email();

    await store.reset(key, newData);
    const newValue = await store.peek(token);

    expect(newValue).to.equal(newData);
    expect(newValue).not.eq(data);
  });

  it("should not change the sleep on the token", async () => {
    const key = faker.internet.userName();
    const token = await store.commission(key, faker.internet.email(), "100ms");

    await sleep(50);
    await store.reset(key, faker.internet.email());
    const newTTL = await redis.pttl(token);

    expect(newTTL).to.lessThanOrEqual(50);
  });

  it("should reset every live session of the key", async () => {
    const key = faker.internet.userName();
    const tokens = [await store.commission(key, "old", "3s"), await store.commission(key, "old", "3s")];

    await store.reset(key, "new");

    expect(await Promise.all(tokens.map(t => store.peek(t)))).to.deep.eq(["new", "new"]);
  });

  it("should not bring back a session that expired on its own", async () => {
    const key = faker.internet.userName();
    const expired = await store.commission(key, "old", "50ms");
    await store.commission(key, "old", "3s");

    await sleep(100);
    await store.reset(key, "new");

    expect(await store.peek(expired)).to.be.null;
    expect(await redis.scard(`octonet:sessions:${key}`)).to.eq(1);
  });

  it("should do nothing for a key without a token", async () => {
    await store.reset(faker.internet.userName(), faker.internet.email());

    expect(await redis.dbsize()).to.equal(0);
  });
});

describe("RedisStore#decommission", () => {
  it("should return a value and destroy the token", async () => {
    const data = faker.internet.email();
    const token = await store.commission(faker.internet.userName(), data, "3s");
    const value = await store.decommission(token);
    const val = await redis.get(token);

    expect(value).to.equal(data);
    expect(val).to.be.null;
  });

  it("should leave the key's other sessions alone", async () => {
    const key = faker.internet.userName();
    const ended = await store.commission(key, faker.internet.email(), "3s");
    const other = await store.commission(key, faker.internet.email(), "3s");

    await store.decommission(ended);

    expect(await store.peek(ended)).to.be.null;
    expect(await store.peek(other)).to.not.be.null;
    expect(await redis.smembers(`octonet:sessions:${key}`)).to.deep.eq([other]);
  });

  it("should leave nothing behind for the key", async () => {
    const token = await store.commission(faker.internet.userName(), faker.internet.email(), "3s");
    await store.decommission(token);

    expect(await redis.dbsize()).to.equal(0);
  });
});

describe("RedisStore#revoke", () => {
  it("should delete token for a key if it exists", async () => {
    const key = faker.internet.userName();
    const token = await store.commission(key, faker.internet.email(), "3s");
    await store.revoke(key);
    const val = await redis.get(token);

    expect(val).to.be.null;
    expect(await redis.dbsize()).to.equal(0);
  });

  it("should end every session of the key", async () => {
    const key = faker.internet.userName();
    const first = await store.commission(key, faker.internet.email(), "3s");
    const latest = await store.commission(key, faker.internet.email(), "3s");

    await store.revoke(key);

    expect(await store.peek(first)).to.be.null;
    expect(await store.peek(latest)).to.be.null;
    expect(await redis.dbsize()).to.equal(0);
  });

  it("should allow one session per key when called before commission", async () => {
    const key = faker.internet.userName();
    const old = await store.commission(key, faker.internet.email(), "3s");

    await store.revoke(key);
    const current = await store.commission(key, faker.internet.email(), "3s");

    expect(await store.peek(old)).to.be.null;
    expect(await store.peek(current)).to.not.be.null;
  });

  it("should leave other keys' tokens alone", async () => {
    const other = await store.commission(faker.internet.userName(), faker.internet.email(), "3s");
    await store.commission("revoked", faker.internet.email(), "3s");

    await store.revoke("revoked");

    expect(await store.peek(other)).to.not.be.null;
  });
});
