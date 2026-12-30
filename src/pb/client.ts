import PocketBase, {
  ClientResponseError,
  isTokenExpired,
  type HealthCheckResponse,
} from "pocketbase";
import type { PocketBaseInstance } from "../config.js";
import {
  getStatus,
  pocketBaseErrorMessage,
} from "./errors.js";

export class PocketBaseClient {
  readonly pb: PocketBase;

  constructor(
    readonly config: PocketBaseInstance,
    private readonly timeoutMs = 30_000,
    private readonly writeTimeoutMs = 600_000,
  ) {
    this.pb = new PocketBase(config.url);
    this.pb.autoCancellation(false).autoClearAuthStore(false);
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
    return this.request(operation, true);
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
