import crypto from "crypto";

import { Redis } from "ioredis";
import ms from "ms";

import { AsyncNullable, TokenStore } from "./store";

interface Session<T> {
  key: string;
  value: T;
}

/**
 * Sessions on redis: a random token per session, and any number of live
 * sessions per key. An index from each key to its live tokens lets `reset` and
 * `revoke` work with only the key. Needs Redis 7.0 or newer.
 */
export class RedisStore implements TokenStore {
  constructor(private redis: Redis) {}

  async commission<T = any>(key: string, val: T, time: string): Promise<string> {
    const token = crypto.randomBytes(32).toString("hex");
    const ttl = ms(time);

    // one transaction, so a session is never live without its index entry
    await this.redis
      .multi()
      .set(token, JSON.stringify({ key, value: val }), "PX", ttl)
      .sadd(indexKey(key), token)
      // the index lives as long as the key's longest session: NX gives a new
      // index its expiry, GT only ever pushes it later
      .pexpire(indexKey(key), ttl, "NX")
      .pexpire(indexKey(key), ttl, "GT")
      .exec();

    await this.prune(key);

    return token;
  }

  async peek<T = any>(token: string): AsyncNullable<T> {
    const session = await this.load<T>(token);
    return session ? session.value : null;
  }

  async extend<T = any>(token: string, time: string): AsyncNullable<T> {
    const session = await this.load<T>(token);
    if (!session) {
      return null;
    }

    const ttl = ms(time);
    await this.redis
      .multi()
      .pexpire(token, ttl)
      .pexpire(indexKey(session.key), ttl, "NX")
      .pexpire(indexKey(session.key), ttl, "GT")
      .exec();

    return session.value;
  }

  async reset<T = any>(key: string, newVal: T): Promise<void> {
    const tokens = await this.redis.smembers(indexKey(key));
    if (tokens.length === 0) return;

    // XX: a session that expired on its own stays gone, and leaves the index
    const value = JSON.stringify({ key, value: newVal });
    const pipeline = this.redis.pipeline();
    tokens.forEach(token => pipeline.set(token, value, "KEEPTTL", "XX"));
    const results = await pipeline.exec();

    const expired = tokens.filter((_, i) => results![i][1] === null);
    if (expired.length > 0) {
      await this.redis.srem(indexKey(key), ...expired);
    }
  }

  async decommission<T = any>(token: string): AsyncNullable<T> {
    const session = await this.load<T>(token);
    if (!session) {
      return null;
    }

    await this.redis.multi().del(token).srem(indexKey(session.key), token).exec();

    return session.value;
  }

  async revoke(key: string): Promise<void> {
    const tokens = await this.redis.smembers(indexKey(key));
    if (tokens.length === 0) return;

    // only the tokens read, so a session started meanwhile stays in the index
    await this.redis
      .multi()
      .del(...tokens)
      .srem(indexKey(key), ...tokens)
      .exec();
  }

  // drop the key's tokens that expired on their own
  private async prune(key: string) {
    const tokens = await this.redis.smembers(indexKey(key));

    const pipeline = this.redis.pipeline();
    tokens.forEach(token => pipeline.exists(token));
    const results = await pipeline.exec();

    const expired = tokens.filter((_, i) => results![i][1] === 0);
    if (expired.length > 0) {
      await this.redis.srem(indexKey(key), ...expired);
    }
  }

  private async load<T>(token: string): Promise<Session<T> | null> {
    const result = await this.redis.get(token);
    return result ? JSON.parse(result) : null;
  }
}

function indexKey(key: string) {
  return `octonet:sessions:${key}`;
}
