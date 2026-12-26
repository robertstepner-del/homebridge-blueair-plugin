import { Logger } from "homebridge";
import { BLUEAIR_API_TIMEOUT, getGigyaConfig } from "./Consts";
import {
  RateLimitError,
  getRetryAt,
  isRateLimitBody,
  isRateLimitStatus,
} from "./RateLimit";
import { Region } from "../utils";

// Blueair now requires a name on accounts, which older accounts can lack
const PENDING_REGISTRATION = 206001;
const INVALID_LOGIN = 403042;
const RATE_LIMIT_REACHED = 403048;

/**
 * The login service answered and refused the login, for example because of a
 * wrong password or a locked account. Repeating it soon can lock the account.
 */
export class LoginRejectedError extends Error {
  /** Time (ms since epoch) before which no new login should be sent. */
  public retryAt = 0;
  public readonly advice: string;

  /** The region has no such account, or the password is wrong. */
  public readonly isUnknownLogin: boolean;

  constructor(code: number, reason: string) {
    super(`Blueair rejected the login: ${reason} (code ${code})`);
    this.name = "LoginRejectedError";
    this.isUnknownLogin = code === INVALID_LOGIN;
    this.advice =
      code === PENDING_REGISTRATION
        ? "The password is not the problem: Blueair wants this account to be completed first. " +
          "Open the Blueair app, sign in and set your name in the account settings"
        : "Check the username, password and region in the plugin settings";
  }
}

export default class GigyaApi {
  private api_key: string;
  private gigyaApiUrl: string;

  constructor(
    private readonly username: string,
    private readonly password: string,
    region: Region,
    private readonly logger: Logger,
  ) {
    const config = getGigyaConfig(region);

    this.logger.debug(
      `Creating Gigya API instance with config: ${JSON.stringify(config)} and username: ${username} and region: ${region}`,
    );

    this.api_key = config.apiKey;
    this.gigyaApiUrl = `https://${config.host}`;
  }

  public async getGigyaSession(): Promise<{ token: string; secret: string }> {
    const params = new URLSearchParams({
      apiKey: this.api_key,
      loginID: this.username,
      password: this.password,
      targetEnv: "mobile",
    });

    const response = await this.apiCall("/accounts.login", params.toString());

    if (!response.sessionInfo) {
      throw new Error("Gigya session error: no sessionInfo in response");
    }

    this.logger.debug("Gigya session received");
    return {
      token: response.sessionInfo.sessionToken,
      secret: response.sessionInfo.sessionSecret,
    };
  }

  public async getGigyaJWT(
    token: string,
    secret: string,
  ): Promise<{ jwt: string }> {
    const params = new URLSearchParams({
      oauth_token: token,
      secret: secret,
      targetEnv: "mobile",
    });

    const response = await this.apiCall("/accounts.getJWT", params.toString());

    if (!response.id_token) {
      throw new Error("Gigya JWT error: no id_token in response");
    }

    this.logger.debug("Gigya JWT received");
    return {
      jwt: response.id_token,
    };
  }

  /** Sent once, because a call without a good answer can count as a login. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async apiCall(url: string, data: string): Promise<any> {
    const response = await fetch(`${this.gigyaApiUrl}${url}?${data}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "*/*",
        Connection: "keep-alive",
        "Accept-Encoding": "gzip, deflate, br",
      },
      signal: AbortSignal.timeout(BLUEAIR_API_TIMEOUT),
    });
    if (isRateLimitStatus(response.status)) {
      throw new RateLimitError(
        `Login service rate limit exceeded (status ${response.status})`,
        getRetryAt(response),
      );
    }
    if (response.status !== 200) {
      throw new Error(
        `Login service error with status ${response.status}: ${response.statusText}`,
      );
    }

    // Gigya reports errors in the body of an HTTP 200 response. Codes from
    // 500000 up are faults on its side, the rest refuse this request.
    const json = (await response.json()) as {
      errorCode?: number;
      errorMessage?: string;
      statusCode?: number;
    };
    const code = json.errorCode ?? 0;
    if (
      code === RATE_LIMIT_REACHED ||
      isRateLimitStatus(json.statusCode ?? 0) ||
      isRateLimitBody(json.errorMessage ?? "")
    ) {
      throw new RateLimitError(
        `Login service rate limit exceeded: ${json.errorMessage} (code ${code})`,
        getRetryAt(response),
      );
    }
    if (code >= 500000) {
      throw new Error(`Login service error: ${json.errorMessage} (${code})`);
    }
    if (code !== 0) {
      throw new LoginRejectedError(code, json.errorMessage ?? "unknown");
    }
    return json;
  }
}
