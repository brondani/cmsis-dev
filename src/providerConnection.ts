export const ARM_PROXY_BASE_URL = "https://openai-api-proxy.geo.arm.com/api/providers/openai/v1";

function isArmProxy(url: string | URL): boolean {
  const endpoint = typeof url === "string" ? URL.parse(url) : url;
  return endpoint?.hostname === new URL(ARM_PROXY_BASE_URL).hostname;
}

export function providerHttpError(url: string | URL, status: number, message?: string): Error {
  if (isArmProxy(url)) {
    if (status === 401) {
      return new Error("The Arm OpenAI API Proxy rejected the key (HTTP 401). Check the personal Arm proxy key in CMSIS-Dev integrations.");
    }
    if (status === 403) {
      return new Error("The Arm OpenAI API Proxy denied access (HTTP 403). Check model permissions and use a key for the Arm network zone where the VS Code extension host runs.");
    }
  }
  return new Error(message || `HTTP ${status}`);
}

export function providerConnectionError(url: string | URL, error: unknown): unknown {
  if (!isArmProxy(url) || !(error instanceof Error)) return error;

  const cause = error.cause ?? error;
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  if (typeof code === "string" && /^(?:CERT_|UNABLE_TO_(?:GET_ISSUER_CERT|VERIFY_LEAF_SIGNATURE)|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)/.test(code)) {
    return new Error("The VS Code extension host could not verify the Arm OpenAI API Proxy certificate. Check the Arm root CA and the host's trust configuration.", { cause: error });
  }
  if (error.name === "TimeoutError" || typeof code === "string" && /^(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)$/.test(code)) {
    return new Error("The VS Code extension host could not reach the Arm OpenAI API Proxy. Check that host's Arm network or VPN connection and try again.", { cause: error });
  }
  return error;
}
