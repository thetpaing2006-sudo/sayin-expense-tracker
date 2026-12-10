import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("./manus-embed.css", import.meta.url), "utf8");

test("Manus embed mode is opt-in and does not alter standalone Sayin", () => {
  assert.ok(html.includes("get('embed') === 'joyfulnest'"));
  assert.ok(html.includes('href="./manus-embed.css'));
  assert.ok(css.includes("html.joyfulnest-embed"));
});

test("embedded finance waits for a trusted Joyfulnest parent context", () => {
  assert.ok(html.includes("IS_JOYNEST_EMBED ? ''"));
  assert.ok(html.includes("JOYNEST_PARENT_ORIGIN"));
  assert.ok(html.includes("event.origin !== JOYNEST_PARENT_ORIGIN"));
  assert.ok(html.includes("event.source !== window.parent"));
  assert.ok(html.includes("JOYNEST_SESSION_CONTEXT"));
});

test("Sayin session is isolated by Joyfulnest user and family and clears on logout", () => {
  assert.ok(html.includes("sayin_joyfulnest_context"));
  assert.ok(html.includes("nextUserId + ':' + nextFamilyId"));
  assert.ok(html.includes("localStorage.removeItem(STORAGE_KEYS.token)"));
  assert.ok(html.includes("localStorage.removeItem(STORAGE_KEYS.wsId)"));
  assert.ok(html.includes("JOYNEST_LOGOUT"));
  assert.ok(html.includes("window.addEventListener('storage'"));
  assert.ok(html.includes("event.key === 'sayin_joyfulnest_context'"));
});

test("embedded mode does not restore the standalone token before the parent handshake", () => {
  assert.ok(html.includes("if (IS_JOYNEST_EMBED) {\n        setAuthUi(false);\n        return;"));
});
