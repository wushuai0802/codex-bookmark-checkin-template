import assert from "node:assert/strict";
import test from "node:test";
import * as browserFacade from "../src/browser.mjs";
import * as vibeQuota from "../src/vibe-quota-flow.mjs";
import * as qaChallenge from "../src/qa-challenge-flow.mjs";
import * as openCdCaptcha from "../src/opencd-captcha-flow.mjs";

test("browser.mjs 门面无损重导出 vibe-quota-flow 与 opencd-captcha-flow 公共接口", () => {
  assert.equal(browserFacade.classifyVibeClaimResponse, vibeQuota.classifyVibeClaimResponse);
  assert.equal(browserFacade.waitForActiveQuotaBenefit, vibeQuota.waitForActiveQuotaBenefit);
  assert.equal(browserFacade.waitForQuotaRequestField, vibeQuota.waitForQuotaRequestField);
  assert.equal(browserFacade.isOpenCdCaptchaRejectedText, openCdCaptcha.isOpenCdCaptchaRejectedText);
  assert.equal(typeof browserFacade.tryOpenCdCaptcha, "function");
  assert.equal(typeof browserFacade.shouldStopCandidateLoop, "function");
  assert.equal(typeof browserFacade.tryQuotaRequestFlow, "function");
  assert.equal(typeof qaChallenge.tryQaFlow, "function");
  assert.equal(typeof qaChallenge.findMatchingQaRule, "function");
});

test("findMatchingQaRule 精确匹配同源问题并忽略其他站点规则", async () => {
  const page = {
    locator: () => ({
      innerText: async () => "每日签到 请问：下面哪一个是标准协议？",
    }),
  };
  const rules = [
    { origin: "https://other.example", questionIncludes: "标准协议", answerText: "HTTP", submitText: "提交" },
    { origin: "https://qa.example", questionIncludes: "标准协议", answerText: "HTTPS", submitText: "提交" },
  ];
  const matched = await qaChallenge.findMatchingQaRule(page, rules, "https://qa.example");
  assert.equal(matched?.answerText, "HTTPS");
  assert.equal(await qaChallenge.findMatchingQaRule(page, rules, "https://none.example"), null);
});

test("tryQaFlow 在未注入 waitForManagedChallenge 时对已提交结果保守退回 interactive_challenge", async () => {
  let checkedIndex = null;
  let clickedSubmit = false;
  const page = {
    locator: (selector) => {
      if (selector === 'input[type="radio"]') {
        return {
          count: async () => 2,
          evaluateAll: async () => [
            { question: "请问测试问题？", options: ["选项A", "选项B"], contextText: "每日签到 请问测试问题？", submitTexts: ["提交"] },
          ],
          nth: (index) => ({ check: async () => { checkedIndex = index; } }),
        };
      }
      if (selector === "body") {
        return { innerText: async () => "每日签到 请问测试问题？" };
      }
      return {
        evaluateAll: async () => [{ index: 0, text: "提交" }],
        nth: () => ({ click: async () => { clickedSubmit = true; } }),
      };
    },
    getByText: () => ({ count: async () => 1, click: async () => { checkedIndex = 0; } }),
  };
  const result = await qaChallenge.tryQaFlow(
    page,
    [{ origin: "https://qa.example", questionIncludes: "测试问题", answerText: "选项A", submitText: "提交" }],
    "https://qa.example",
    { actionWaitMs: 0 },
  );
  assert.equal(checkedIndex, 0);
  assert.equal(clickedSubmit, true);
  assert.equal(result.status, "interactive_challenge");
  assert.equal(result.qa.verified, false);
});

test("shouldStopCandidateLoop 在 PT 目标 deferred 时立即中止，防止网络抖动跌落到 attendance.php", () => {
  assert.equal(
    browserFacade.shouldStopCandidateLoop(
      { status: "deferred", retryCause: "upstream_unavailable", submissionAttempted: false },
      { isPtTarget: true },
    ),
    true,
  );
  assert.equal(
    browserFacade.shouldStopCandidateLoop(
      { status: "deferred", retryCause: "harvest_waiting", submissionAttempted: false },
      { isPtTarget: true },
    ),
    true,
  );
  assert.equal(
    browserFacade.shouldStopCandidateLoop(
      { status: "error", submissionAttempted: false },
      { isPtTarget: true },
    ),
    true,
  );
  assert.equal(
    browserFacade.shouldStopCandidateLoop(
      { status: "deferred", retryCause: "upstream_unavailable", submissionAttempted: false },
      { isPtTarget: false },
    ),
    false,
  );
});

test("processTarget 对 PT 目标在首候选 index.php 网络暂不可用时绝不访问后续 attendance.php", async () => {
  const visited = [];
  const context = {
    newPage: async () => ({
      url: () => "https://tracker.example/index.php",
      close: async () => {},
    }),
  };
  const target = {
    origin: "https://tracker.example",
    title: "Synthetic PT Site",
    folderNames: ["PT"],
    candidates: ["https://tracker.example/index.php", "https://tracker.example/attendance.php"],
    allowedOrigins: ["https://tracker.example"],
  };
  const result = await browserFacade.processTarget(
    context,
    target,
    { retryCount: 0, retryDelayMs: 0, failureScreenshots: false, deferredRetryDelayMs: 60000 },
    [],
    "",
    {
      runCandidate: async (_page, _target, candidateUrl) => {
        visited.push(candidateUrl);
        return {
          status: "deferred",
          retryCause: "upstream_unavailable",
          submissionAttempted: false,
          reason: "站点网络暂时不可用，已安排自动重试",
        };
      },
    },
  );
  assert.deepEqual(visited, ["https://tracker.example/index.php"]);
  assert.equal(result.status, "deferred");
  assert.equal(result.retryCause, "upstream_unavailable");
  assert.equal(result.submissionAttempted, false);
  assert.equal(result.candidateHistory.length, 1);
});

test("runOpenCdCaptchaFlow 首轮会等待延迟挂载的 iframe#i_signin 控件，避免误判弹窗缺失", async () => {
  let polls = 0;
  let frameBody = "";
  const frame = {
    locator: (selector) => {
      if (selector === 'input[name="imagestring"]') {
        return {
          count: async () => {
            polls += 1;
            return polls >= 3 ? 1 : 0;
          },
          fill: async () => {},
        };
      }
      if (selector === "button#ok") {
        return {
          count: async () => (polls >= 3 ? 1 : 0),
          click: async () => { frameBody = '{"state":"success","msg":"签到成功"}'; },
        };
      }
      if (selector === "img") {
        return {
          count: async () => (polls >= 3 ? 1 : 0),
          first: () => ({
            screenshot: async () => Buffer.from("delayed-img"),
            getAttribute: async () => "/image.php?h=1",
          }),
        };
      }
      if (selector === 'input[type="hidden"][name="imagehash"]') {
        return { count: async () => 1, first: () => ({ inputValue: async () => "hash-1" }) };
      }
      if (selector === "body") {
        return { innerText: async () => frameBody };
      }
      return { count: async () => 0 };
    },
  };
  let waitedAttach = false;
  const page = {
    url: () => "https://open.cd/index.php#",
    frameLocator: () => frame,
    locator: (selector) => {
      if (selector === "iframe#i_signin") {
        return {
          first: () => ({ waitFor: async () => { waitedAttach = true; } }),
          count: async () => 1,
        };
      }
      return { innerText: async () => "" };
    },
  };
  const res = await openCdCaptcha.runOpenCdCaptchaFlow(page, "https://open.cd", {}, {
    recognize: async () => ({ code: "AB12CD", confidence: 92 }),
    secondOpinion: async (_img, local) => local,
    sleepFn: async () => {},
    dialogWaitMs: 1000,
  });
  assert.equal(waitedAttach, true);
  assert.equal(res.status, "signed");
  assert.equal(polls >= 3, true);
});

test("runOpenCdCaptchaFlow 在 iframe#i_signin 始终未挂载时及时返回 null", async () => {
  let sleepCalls = 0;
  const frame = { locator: () => ({ count: async () => 0 }) };
  const page = {
    url: () => "https://open.cd/index.php#",
    frameLocator: () => frame,
    locator: (selector) => {
      if (selector === "iframe#i_signin") {
        return {
          first: () => ({ waitFor: async () => { throw new Error("timeout"); } }),
          count: async () => 0,
        };
      }
      return { count: async () => 0 };
    },
  };
  const res = await openCdCaptcha.runOpenCdCaptchaFlow(page, "https://open.cd", {}, {
    sleepFn: async () => { sleepCalls += 1; },
    dialogWaitMs: 1000,
  });
  assert.equal(res, null);
  assert.equal(sleepCalls, 0);
});
