import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_EASYTIER_WEB_CONFIG_SERVER,
  easyTierArgSecrets,
  easyTierWebConfigSecrets,
  easyTierWebConfigValue,
  redactEasyTierLogLine,
  renderEasyTierArgs,
  resolveEasyTierWebConfig,
  resolveEasyTierWebConfigFromEnv,
} from "../lib/easytier-config.js";

test("bare legacy Web username is expanded to a full config-server URL", () => {
  assert.equal(
    resolveEasyTierWebConfig("user-token"),
    `${DEFAULT_EASYTIER_WEB_CONFIG_SERVER}/user-token`
  );
});

test("full config-server URLs are preserved", () => {
  const url = "udp://private.example:22020/team%2Ftoken";
  assert.equal(resolveEasyTierWebConfig(url), url);
});

test("bare tokens are percent-encoded before becoming a URL path", () => {
  assert.equal(
    resolveEasyTierWebConfig("name with/slash"),
    `${DEFAULT_EASYTIER_WEB_CONFIG_SERVER}/name%20with%2Fslash`
  );
});

test("new config-server variable wins over legacy variable", () => {
  assert.equal(
    easyTierWebConfigValue({
      EASYTIER_CONFIG_SERVER: " udp://new.example:22020/new ",
      EASYTIERWEB_USERNAME: "legacy",
    }),
    "udp://new.example:22020/new"
  );
  assert.equal(
    resolveEasyTierWebConfigFromEnv({ EASYTIERWEB_USERNAME: " legacy " }),
    `${DEFAULT_EASYTIER_WEB_CONFIG_SERVER}/legacy`
  );
});

test("an empty new variable falls back to the legacy variable", () => {
  assert.equal(
    resolveEasyTierWebConfigFromEnv({
      EASYTIER_CONFIG_SERVER: "   ",
      EASYTIERWEB_USERNAME: "legacy",
    }),
    `${DEFAULT_EASYTIER_WEB_CONFIG_SERVER}/legacy`
  );
});

test("secret arguments are masked in logs without hiding ordinary flags", () => {
  const args = [
    "--machine-id", "machine-1",
    "-w", "udp://host:22020/secret-token",
    "--network-name", "private",
    "--network-secret=my-secret",
    "--no-tun",
  ];
  assert.equal(
    renderEasyTierArgs(args),
    "--machine-id machine-1 -w *** --network-name private --network-secret=*** --no-tun"
  );
  assert.deepEqual(easyTierArgSecrets(args), ["udp://host:22020/secret-token", "my-secret"]);
});

test("config-server URL and token are removed from child output", () => {
  const url = `${DEFAULT_EASYTIER_WEB_CONFIG_SERVER}/token%2Fwith%2Fslash`;
  const secrets = easyTierWebConfigSecrets("token/with/slash", url);
  assert.match(
    redactEasyTierLogLine(`Web client server: ${url}`, secrets),
    /Web client server: \*\*\*/
  );
  assert.doesNotMatch(
    redactEasyTierLogLine(`Web client server: ${url}`, secrets),
    /token|slash/
  );
});
