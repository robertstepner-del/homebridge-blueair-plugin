import type { Logger } from "homebridge";
import { ClientSubscribeCallback, connect, MqttClient } from "mqtt";
import { performance } from "node:perf_hooks";

// Broker endpoints and topics: github.com/dahlb/blueair_api/blob/main/docs/mqtt.md
const brokers: Partial<Record<string, string>> = {
  "us-east-2": "a3tpdpjvxk6yog-ats.iot.us-east-2.amazonaws.com",
  "eu-west-1": "a3tpdpjvxk6yog-ats.iot.eu-west-1.amazonaws.com",
  "cn-north-1": "a2du5f95w7oz2a.ats.iot.cn-north-1.amazonaws.com.cn",
};
const authKeys = ["Name", "Signature", "Token"].map(
  (suffix) => `X-Amz-CustomAuthorizer-${suffix}`,
);
// AWS IoT refuses a request with more topics than this
const MAX_TOPICS_PER_REQUEST = 8;

const sensorTopic = (id: string) => `d/${id}/s/5s`;
const stateTopic = (id: string) => `$aws/things/${id}/shadow/update/documents`;

/** A reading counts as current for this long. Devices send every 5 seconds. */
export const LIVE_TTL = 120_000;

type ShadowDocument = { current: { state?: { reported?: unknown } } };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * What the devices send by themselves over MQTT: their readings every five
 * seconds, and their states when one changes.
 */
export class LiveFeed {
  onSensors?: (id: string, sensors: [name: string, value: unknown][]) => void;
  onStates?: (id: string, states: Record<string, unknown>) => void;
  // Asks the owner to log in again when the broker keeps refusing the feed.
  onAuthStale?: () => void;
  private failedCloses = 0;
  private lastAuthRequest = -Infinity;
  private lastMessage = -Infinity;
  private subackTimer?: NodeJS.Timeout;
  private client?: MqttClient;
  private timer?: NodeJS.Timeout;
  private headers?: Record<string, string>;
  private readonly ids = new Set<string>();
  private closed = false;
  private warned = false;

  constructor(
    private readonly region: string,
    private readonly logger: Pick<Logger, "warn"> &
      Partial<Pick<Logger, "info">>,
    private readonly open = connect,
  ) {}

  setAuth(login: Record<string, unknown>): void {
    if (this.closed) {
      return;
    }
    this.disconnect();
    this.failedCloses = 0;
    const headers = Object.fromEntries(
      authKeys.map((k) => [k, login[`ba_${k}`]]),
    );
    this.headers = Object.values(headers).every(
      (v) => typeof v === "string" && v,
    )
      ? (headers as Record<string, string>)
      : undefined;
    // A control write can renew credentials long before the next status poll.
    this.connectIfNeeded();
  }

  /** Adds devices. One that a status leaves out for a while is kept. */
  watch(ids: string[]): void {
    const added = ids.filter((id) => /^[\w-]+$/.test(id) && !this.ids.has(id));
    if (added.length > 0) {
      this.disconnect();
      added.forEach((id) => this.ids.add(id));
    }
    this.connectIfNeeded();
  }

  private connectIfNeeded(): void {
    const ids = [...this.ids];
    const broker = brokers[this.region];
    if (this.closed || this.client || !ids.length) {
      return;
    }
    if (!broker || !this.headers) {
      this.warnUnavailable();
      return;
    }
    const topics = [...ids.map(sensorTopic), ...ids.map(stateTopic)];
    try {
      const client = this.open(`wss://${broker}/mqtt`, {
        connectTimeout: 10_000,
        reconnectPeriod: 30_000,
        reconnectOnConnackError: true,
        resubscribe: false,
        subscribeBatchSize: MAX_TOPICS_PER_REQUEST,
        wsOptions: {
          headers: this.headers,
          rejectUnauthorized: true,
          followRedirects: false,
        },
      });
      this.client = client;
      let subscribedAt: number | undefined;
      const subscribe = () => {
        if (this.client !== client || !client.connected || this.subackTimer) {
          return;
        }
        // A lost SUBACK must not leave pending subscriptions piling up.
        const timeout = setTimeout(() => {
          this.clearSubscriptionTimeout();
          this.warnUnavailable();
          client.stream.destroy(); // Let MQTT.js reconnect.
        }, 10_000).unref();
        this.subackTimer = timeout;
        const onSubscribe: ClientSubscribeCallback = (error, grants) => {
          if (this.subackTimer !== timeout) {
            return;
          }
          this.clearSubscriptionTimeout();
          // Subscribed is not the same as working: wait for a message.
          subscribedAt ??= performance.now();
          if (
            error ||
            grants?.length !== topics.length ||
            grants.some(({ qos }) => qos >= 128) ||
            performance.now() - subscribedAt >= LIVE_TTL
          ) {
            this.warnUnavailable();
          }
        };
        try {
          client.subscribe(topics, onSubscribe);
        } catch {
          this.clearSubscriptionTimeout();
          this.warnUnavailable();
        }
      };
      client.on("connect", subscribe);
      // MQTT.js can close without emitting an error on a rejected WebSocket upgrade.
      client.on("error", () => {
        if (this.client === client) {
          this.warnUnavailable();
        }
      });
      client.on("close", () => {
        if (this.client !== client) {
          return;
        }
        this.clearSubscriptionTimeout();
        subscribedAt = undefined;
        this.warnUnavailable();
        // Retries reuse the same headers, so repeated failures need a new login.
        if (
          ++this.failedCloses >= 3 &&
          performance.now() - this.lastAuthRequest >= 3_600_000
        ) {
          this.failedCloses = 0;
          this.lastAuthRequest = performance.now();
          this.onAuthStale?.();
        }
      });
      // Renew the device-side streaming TTL.
      this.timer = setInterval(subscribe, 60_000).unref();
      client.on("message", (topic, payload, packet) => {
        if (
          this.client !== client ||
          packet.retain ||
          !topics.includes(topic)
        ) {
          return;
        }
        let message: unknown;
        try {
          message = JSON.parse(payload.toString());
        } catch {
          return;
        }
        this.lastMessage = performance.now();
        this.failedCloses = 0;
        if (this.warned) {
          this.warned = false;
          this.logger.info?.("Live updates are back.");
        }
        this.pass(topic, message);
      });
    } catch {
      this.warnUnavailable();
    }
  }

  private pass(topic: string, message: unknown): void {
    const [root, first, second] = topic.split("/");
    if (root === "d") {
      if (Array.isArray(message)) {
        const sensors = message.filter(isObject);
        this.onSensors?.(
          first,
          sensors.map(({ n, v }) => [String(n), v]),
        );
      }
      return;
    }
    const { current } = (message ?? {}) as Partial<ShadowDocument>;
    const states = current?.state?.reported;
    if (isObject(states)) {
      this.onStates?.(second, states);
    }
  }

  close(): void {
    this.closed = true;
    this.headers = undefined;
    this.disconnect();
  }

  /** Warns once, and not for a short drop. */
  private warnUnavailable(): void {
    if (!this.warned && performance.now() - this.lastMessage >= LIVE_TTL) {
      this.warned = true;
      this.logger.warn("Live updates are not available. Polling continues.");
    }
  }

  private clearSubscriptionTimeout(): void {
    clearTimeout(this.subackTimer);
    this.subackTimer = undefined;
  }

  private disconnect(): void {
    this.clearSubscriptionTimeout();
    clearInterval(this.timer);
    const client = this.client;
    this.client = undefined;
    client?.end(true);
  }
}
