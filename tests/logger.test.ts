import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  FileSystemLogger,
  formatLocalTimestamp,
  maskProxyForLog,
  redactSensitiveText,
} from "../src/core/logger.js";

test("redactSensitiveText and maskProxyForLog strip tokens and proxy passwords", () => {
  assert.equal(
    redactSensitiveText("https://api.telegram.org/bot123456:ABCDEF1234567890_SECRET_TOKEN/sendMessage"),
    "https://api.telegram.org/bot***/sendMessage",
  );
  assert.equal(
    redactSensitiveText("proxy=198.51.100.10:10000@myUser:mySecretPass"),
    "proxy=198.51.100.10:10000@***",
  );
  assert.equal(
    redactSensitiveText("socks5://user1:pass1@1.2.3.4:1080"),
    "socks5://***@1.2.3.4:1080",
  );

  assert.equal(maskProxyForLog("198.51.100.10:10000@user:pass"), "socks5://198.51.100.10:10000");
  assert.equal(maskProxyForLog("http://user:pass@10.0.0.2:8080"), "http://10.0.0.2:8080");
  assert.equal(maskProxyForLog(undefined), "direct");
});

test("FileSystemLogger writes local-timestamped daily logs, masks secrets, and prunes expired files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-logs-"));
  const fixedNow = new Date(2026, 11, 4, 1, 35, 9, 42).getTime();
  const stalePath = path.join(tmpDir, "platform-2026-10-01.log");
  fs.writeFileSync(stalePath, "old log", "utf8");

  const logger = new FileSystemLogger({
    logDir: tmpDir,
    retentionDays: 14,
    now: () => fixedNow,
  });

  logger.info("scheduler", "check.done", {
    found: 48,
    secretLeakAttempt: "socks5://alice:supersecret@198.51.100.10:10000",
  });
  logger.warn("zen", "http.refusal", { statusCode: 403 });

  const { date, stamp } = formatLocalTimestamp(fixedNow);
  assert.equal(date, "2026-12-04");
  assert.equal(stamp, "2026-12-04 01:35:09.042");

  const logPath = logger.getCurrentLogPath();
  assert.equal(logPath, path.join(tmpDir, "platform-2026-12-04.log"));

  const contents = fs.readFileSync(logPath, "utf8");
  assert.match(contents, /^\[2026-12-04 01:35:09\.042\] \[INFO \] \[scheduler\] check\.done /m);
  assert.match(contents, /\[2026-12-04 01:35:09\.042\] \[WARN \] \[zen\] http\.refusal \{"statusCode":403\}/);
  assert.doesNotMatch(contents, /supersecret/);
  assert.equal(fs.existsSync(stalePath), false);

  logger.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
