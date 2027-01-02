import PocketBase, {
  isTokenExpired,
  type CollectionModel,
  type HealthCheckResponse,
} from "pocketbase";
import type { PocketBaseInstance } from "../config.js";
import {
  getStatus,
  pocketBaseErrorMessage,
} from "./errors.js";

export class PocketBaseClient {
  readonly pb: PocketBase;
  private collectionsCache?: {
    expiresAt: number;
    promise: Promise<Map<string, CollectionModel>>;
  };

  constructor(
    readonly config: PocketBaseInstance,
    private readonly timeoutMs = 30_000,
    private readonly writeTimeoutMs = 600_000,
  ) {
    this.pb = new PocketBase(config.url);
    this.pb.autoCancellation(false).autoClearAuthStore(false).autoAuthRefresh(false);
    if (config.token) {
      this.pb.authStore.save(config.token);
    }
    this.pb.beforeSend = (url, options) => ({
      url,
      options: {
        ...options,
        // Writes (backup, restore, SQL, upload, import) can take far longer than reads.
        signal: AbortSignal.timeout(
          !options.method || options.method === "GET" ? this.timeoutMs : this.writeTimeoutMs,
        ),
      },
    });
  }

  async health(): Promise<HealthCheckResponse> {
    return this.read(() => this.pb.health.check());
  }

  async read<T>(operation: () => Promise<T>): Promise<T> {
    return this.request(operation);
  }

  async write<T>(operation: () => Promise<T>): Promise<T> {
    this.invalidateCollectionsCache();
    try {
      return await this.request(operation, true);
    } finally {
      this.invalidateCollectionsCache();
    }
  }

  async getCollectionMap(): Promise<Map<string, CollectionModel>> {
    const now = Date.now();
    if (this.collectionsCache && this.collectionsCache.expiresAt > now) {
      return this.collectionsCache.promise;
    }
    const promise = this.read(() => this.pb.collections.getFullList())
      .then((list) => {
        const byKey = new Map<string, CollectionModel>();
        for (const col of list) {
          if (col.id) byKey.set(col.id, col);
          if (col.name) byKey.set(col.name, col);
        }
        return byKey;
      })
      .catch((error) => {
        if (this.collectionsCache?.promise === promise) {
          this.collectionsCache = undefined;
        }
        throw error;
      });
    this.collectionsCache = { expiresAt: now + 30_000, promise };
    return promise;
  }

  invalidateCollectionsCache(): void {
    this.collectionsCache = undefined;
  }

  private get authMethod(): "none" | "password" | "token" {
    if (this.config.token) return "token";
    if (this.config.email && this.config.password) return "password";
    return "none";
  }

  private async authenticate(): Promise<void> {
    const { email, password } = this.config;
    if (!email || !password) return;

    try {
      await this.pb.collection("_superusers").authWithPassword(email, password);
    } catch (error) {
      throw new Error(pocketBaseErrorMessage(error, this.config.url, "password"), { cause: error });
    }
  }

  async ensureAuthentication(): Promise<void> {
    if (this.authMethod !== "password") return;
    const token = this.pb.authStore.token;
    if (!token || isTokenExpired(token, 120)) {
      await this.authenticate();
    }
  }

  private async request<T>(operation: () => Promise<T>, write = false): Promise<T> {
    await this.ensureAuthentication();
    let authRetried = false;
    let rateLimitRetries = 0;

    while (true) {
      try {
        return await operation();
      } catch (error) {
        if (getStatus(error) === 401 && this.authMethod === "password" && !authRetried) {
          await this.authenticate();
          authRetried = true;
          continue;
        }

        if (getStatus(error) === 429 && !write && rateLimitRetries < 3) {
          await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** rateLimitRetries));
          rateLimitRetries += 1;
          continue;
        }

        throw new Error(
          pocketBaseErrorMessage(error, this.config.url, this.authMethod),
          { cause: error },
        );
      }
    }
  }
}
