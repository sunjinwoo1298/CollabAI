import Redis from "ioredis";
import crypto from "crypto";
import * as Y from "yjs";
import { RoomChatMessage } from "../../types/collaboration";

export const SERVER_ID = `ws_srv_${crypto.randomUUID()}`;

const CACHE_TTL_SECONDS = 24 * 60 * 60;
const CACHE_COMPACT_THRESHOLD = 200;

// A set of every Yjs update for the room. Yjs updates can be applied in any
// order, so several server instances can add to it without overwriting each other.
const cacheKey = (roomId: string) => `yjs:updates:${roomId}`;

export interface RedisMessage {
  serverId: string;
  roomId: string;
  type: "doc-update" | "awareness" | "chat";
  payload: string; // base64 encoded binary or JSON string
  timestamp: number;
}

export class RedisPubSubManager {
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;
  private isConnected = false;
  private roomCallbacks = new Map<
    string,
    {
      onDocUpdate: (update: Uint8Array) => void;
      onAwarenessUpdate: (update: Uint8Array) => void;
      onChatMessage?: (message: RoomChatMessage) => void;
    }
  >();

  constructor() {
    const redisUrl = process.env.REDIS_URL;
    if (redisUrl) {
      this.initRedis(redisUrl);
    } else {
      console.log(
        "[Redis] No REDIS_URL provided. Running in single-instance in-memory mode."
      );
    }
  }

  private initRedis(redisUrl: string) {
    try {
      this.pubClient = new Redis(redisUrl, {
        maxRetriesPerRequest: 3,
        retryStrategy: (times) => {
          if (times > 10) return null; // stop retrying after 10 attempts
          return Math.min(times * 200, 3000);
        },
      });

      this.subClient = new Redis(redisUrl, {
        maxRetriesPerRequest: 3,
        retryStrategy: (times) => {
          if (times > 10) return null;
          return Math.min(times * 200, 3000);
        },
      });

      this.pubClient.on("connect", () => {
        this.isConnected = true;
        console.log(`[Redis] Publisher connected (Node ID: ${SERVER_ID})`);
      });

      this.pubClient.on("error", (err) => {
        console.warn("[Redis] Publisher connection warning:", err.message);
      });

      this.subClient.on("connect", () => {
        console.log(`[Redis] Subscriber connected (Node ID: ${SERVER_ID})`);
        this.setupSubscriber();
      });

      this.subClient.on("error", (err) => {
        console.warn("[Redis] Subscriber connection warning:", err.message);
      });
    } catch (err) {
      console.warn(
        "[Redis] Failed to initialize Redis. Running in standalone mode.",
        err
      );
    }
  }

  private setupSubscriber() {
    if (!this.subClient) return;

    this.subClient.on("message", (channel, messageStr) => {
      try {
        const msg = JSON.parse(messageStr) as RedisMessage;

        // Ignore messages published by this exact server instance to avoid echoing
        if (msg.serverId === SERVER_ID) return;

        const callbacks = this.roomCallbacks.get(msg.roomId);
        if (!callbacks) return;

        if (msg.type === "doc-update") {
          const binaryPayload = new Uint8Array(Buffer.from(msg.payload, "base64"));
          callbacks.onDocUpdate(binaryPayload);
        } else if (msg.type === "awareness") {
          const binaryPayload = new Uint8Array(Buffer.from(msg.payload, "base64"));
          callbacks.onAwarenessUpdate(binaryPayload);
        } else if (msg.type === "chat") {
          try {
            const chatMessage = JSON.parse(msg.payload) as RoomChatMessage;
            callbacks.onChatMessage?.(chatMessage);
          } catch (err) {
            console.error("[Redis] Error parsing chat message payload:", err);
          }
        }
      } catch (err) {
        console.error("[Redis] Error parsing pubsub message:", err);
      }
    });
  }

  /**
   * Subscribes to Redis channels for a specific Yjs room.
   */
  public async subscribeToRoom(
    roomId: string,
    onDocUpdate: (update: Uint8Array) => void,
    onAwarenessUpdate: (update: Uint8Array) => void,
    onChatMessage?: (message: RoomChatMessage) => void
  ) {
    this.roomCallbacks.set(roomId, { onDocUpdate, onAwarenessUpdate, onChatMessage });

    if (this.subClient && this.isConnected) {
      try {
        await this.subClient.subscribe(`yjs:room:${roomId}`);
      } catch (err) {
        console.warn(`[Redis] Failed to subscribe to room ${roomId}:`, err);
      }
    }
  }

  /**
   * Unsubscribes from Redis channels for a room when closed.
   */
  public async unsubscribeFromRoom(roomId: string) {
    this.roomCallbacks.delete(roomId);

    if (this.subClient && this.isConnected) {
      try {
        await this.subClient.unsubscribe(`yjs:room:${roomId}`);
      } catch (err) {
        console.warn(`[Redis] Failed to unsubscribe from room ${roomId}:`, err);
      }
    }
  }

  /**
   * Publishes a document CRDT update to other WebSocket instances.
   */
  public async publishDocUpdate(roomId: string, update: Uint8Array) {
    if (!this.pubClient || !this.isConnected) return;

    const base64Update = Buffer.from(update).toString("base64");
    const msg: RedisMessage = {
      serverId: SERVER_ID,
      roomId,
      type: "doc-update",
      payload: base64Update,
      timestamp: Date.now(),
    };

    try {
      await this.pubClient.publish(`yjs:room:${roomId}`, JSON.stringify(msg));
      await this.cacheDocUpdate(roomId, base64Update);
    } catch (err) {
      console.warn(`[Redis] Failed to publish doc update for ${roomId}:`, err);
    }
  }

  /**
   * Publishes an ephemeral Awareness update to other WebSocket instances.
   */
  public async publishAwarenessUpdate(roomId: string, update: Uint8Array) {
    if (!this.pubClient || !this.isConnected) return;

    const msg: RedisMessage = {
      serverId: SERVER_ID,
      roomId,
      type: "awareness",
      payload: Buffer.from(update).toString("base64"),
      timestamp: Date.now(),
    };

    try {
      await this.pubClient.publish(`yjs:room:${roomId}`, JSON.stringify(msg));
    } catch (err) {
      console.warn(`[Redis] Failed to publish awareness for ${roomId}:`, err);
    }
  }

  /**
   * Publishes a validated room chat message to other WebSocket instances via Redis Pub/Sub.
   */
  public async publishChatMessage(roomId: string, message: RoomChatMessage) {
    if (!this.pubClient || !this.isConnected) return;

    const msg: RedisMessage = {
      serverId: SERVER_ID,
      roomId,
      type: "chat",
      payload: JSON.stringify(message),
      timestamp: Date.now(),
    };

    try {
      await this.pubClient.publish(`yjs:room:${roomId}`, JSON.stringify(msg));
    } catch (err) {
      console.warn(`[Redis] Failed to publish chat message for ${roomId}:`, err);
    }
  }

  /**
   * Loads cached active room state from Redis when a room initializes.
   */
  public async getCachedDocState(roomId: string): Promise<Uint8Array | null> {
    if (!this.pubClient || !this.isConnected) return null;

    try {
      const cached = await this.pubClient.smembers(cacheKey(roomId));
      if (cached.length > 0) {
        return this.mergeCachedUpdates(cached);
      }
    } catch (err) {
      console.warn(`[Redis] Failed to get cached state for ${roomId}:`, err);
    }
    return null;
  }

  /**
   * Adds an update to the room cache and refreshes its 24h TTL.
   */
  private async cacheDocUpdate(roomId: string, base64Update: string) {
    if (!this.pubClient) return;

    const key = cacheKey(roomId);
    await this.pubClient.sadd(key, base64Update);
    await this.pubClient.expire(key, CACHE_TTL_SECONDS);

    if ((await this.pubClient.scard(key)) > CACHE_COMPACT_THRESHOLD) {
      await this.compactCache(key);
    }
  }

  /**
   * Replaces the cached updates with one merged update. Only the entries that
   * were merged are removed, so updates added meanwhile are preserved.
   */
  private async compactCache(key: string) {
    if (!this.pubClient) return;

    const entries = await this.pubClient.smembers(key);
    if (entries.length < 2) return;

    const merged = Buffer.from(this.mergeCachedUpdates(entries)).toString("base64");
    const obsolete = entries.filter((entry) => entry !== merged);

    await this.pubClient
      .multi()
      .sadd(key, merged)
      .srem(key, ...obsolete)
      .expire(key, CACHE_TTL_SECONDS)
      .exec();
  }

  private mergeCachedUpdates(entries: string[]): Uint8Array {
    return Y.mergeUpdates(
      entries.map((entry) => new Uint8Array(Buffer.from(entry, "base64")))
    );
  }
}

export const redisManager = new RedisPubSubManager();
