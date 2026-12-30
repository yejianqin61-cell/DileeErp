require("reflect-metadata");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Logger } = require("@nestjs/common");
const { TicketAutoCompleteService } = require("../../dist/modules/agent-tickets/ticket-auto-complete.service.js");

test("auto-complete 两个定时器回调失败时记录错误名且不含正文与连接串", async () => {
  const secret = "postgresql://user:super-secret@127.0.0.1:5432/prod";
  const logs = [];
  const originalError = Logger.prototype.error;
  const originalSetTimeout = global.setTimeout;
  const originalSetInterval = global.setInterval;
  const originalClearTimeout = global.clearTimeout;
  const originalClearInterval = global.clearInterval;

  let timeoutCallback = null;
  let intervalCallback = null;

  Logger.prototype.error = function error(message, ...rest) {
    logs.push([String(message), ...rest.map(String)].join(" "));
  };
  global.setTimeout = (fn) => {
    timeoutCallback = fn;
    return { unref() {} };
  };
  global.setInterval = (fn) => {
    intervalCallback = fn;
    return { unref() {} };
  };
  global.clearTimeout = () => {};
  global.clearInterval = () => {};

  const service = new TicketAutoCompleteService({}, {}, {});
  let calls = 0;
  service.runOnce = async () => {
    calls += 1;
    if (calls === 1) {
      const err = new Error(`boom ${secret}`);
      err.name = "DbTimeoutError";
      throw err;
    }
    throw `raw failure ${secret}`;
  };

  try {
    service.onModuleInit();
    assert.equal(typeof timeoutCallback, "function");
    assert.equal(typeof intervalCallback, "function");

    timeoutCallback();
    await new Promise((resolve) => originalSetTimeout(resolve, 20));

    intervalCallback();
    await new Promise((resolve) => originalSetTimeout(resolve, 20));

    assert.equal(logs.length, 2);
    assert.match(logs[0], /DbTimeoutError/);
    assert.doesNotMatch(logs[0], /boom/);
    assert.doesNotMatch(logs[0], /super-secret/);
    assert.doesNotMatch(logs[0], /postgresql:\/\//);

    assert.match(logs[1], /string/);
    assert.doesNotMatch(logs[1], /raw failure/);
    assert.doesNotMatch(logs[1], /super-secret/);
    assert.doesNotMatch(logs[1], /postgresql:\/\//);
  } finally {
    service.onModuleDestroy();
    Logger.prototype.error = originalError;
    global.setTimeout = originalSetTimeout;
    global.setInterval = originalSetInterval;
    global.clearTimeout = originalClearTimeout;
    global.clearInterval = originalClearInterval;
  }
});
