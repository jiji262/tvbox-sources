import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const publisher = fileURLToPath(new URL("./publish-health.sh", import.meta.url));
const files = {
  live: ["generated/live.m3u", "generated/live-health.json"],
  source: ["generated/sources.json", "generated/health.json"],
};
const env = {
  PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file", LC_ALL: "C",
  GITHUB_REPOSITORY_OWNER: "fork-owner", GITHUB_REPOSITORY_OWNER_ID: "42",
};

function git(cwd, args) {
  return execFileSync("git", ["-c", "user.name=Tests", "-c", "user.email=ci@example.test", ...args],
    { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "publish-health-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "origin.git");
  const seed = join(root, "seed");
  git(root, ["init", "-q", "-b", "main", seed]);
  git(seed, ["commit", "--allow-empty", "-qm", "init"]);
  mkdirSync(join(seed, "generated"));
  mkdirSync(join(seed, "live"));
  for (const file of ["sources.json", "live/channels.json", ...Object.values(files).flat()]) {
    writeFileSync(join(seed, file), "old\n");
  }
  git(seed, ["add", "."]);
  git(seed, ["commit", "-qm", "baseline"]);
  git(root, ["clone", "--bare", seed, remote]);
  const jobs = {};
  for (const kind of Object.keys(files)) {
    const dir = join(root, kind);
    git(root, ["clone", "--depth=2", pathToFileURL(remote).href, dir]);
    jobs[kind] = dir;
  }
  return { remote, ...jobs };
}

function publish(cwd, kind) {
  return spawnSync("bash", [publisher, kind], { cwd, env, encoding: "utf8", timeout: 15000 });
}

function commitFile(cwd, file, value) {
  writeFileSync(join(cwd, file), value);
  git(cwd, ["add", "--", file]);
  git(cwd, ["commit", "-qm", "concurrent change"]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

for (const order of [["live", "source"], ["source", "live"]]) {
  test(`${order.join(" → ")} 从相同 main 开始检测，后发布的任务保留双方产物`, (t) => {
    const jobs = fixture(t);
    const base = git(jobs.remote, ["rev-parse", "main"]);
    for (const kind of order) {
      for (const file of files[kind]) writeFileSync(join(jobs[kind], file), "new " + file);
      const result = publish(jobs[kind], kind);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    assert.equal(git(jobs.remote, ["rev-parse", "main~2"]), base);
    for (const file of Object.values(files).flat()) {
      assert.equal(git(jobs.remote, ["show", "main:" + file]), "new " + file);
    }
  });
}

test("已同步、尚未完成推送时 main 再次前进，重新发布且不丢并发提交", (t) => {
  const { source, live, remote } = fixture(t);
  const concurrent = commitFile(live, "generated/live.m3u", "new live");
  // Git 已与远端协商好原来的 main，此时让另一份检出先完成推送。
  writeFileSync(join(source, ".git/hooks/pre-push"), `#!/bin/sh
set -e
if [ ! -e .git/raced ]; then
  git -C ../live push origin HEAD:main </dev/null
  touch .git/raced
fi
`, { mode: 0o755 });
  writeFileSync(join(source, "generated/health.json"), "new health");
  const result = publish(source, "source");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(git(remote, ["rev-parse", "main^"]), concurrent);
  assert.equal(git(remote, ["show", "main:generated/health.json"]), "new health");
  assert.equal(git(remote, ["show", "main:generated/live.m3u"]), "new live");
});

test("远端拒绝且 main 未前进时报告失败，不重复推送", (t) => {
  const { source, remote } = fixture(t);
  const base = git(remote, ["rev-parse", "main"]);
  writeFileSync(join(remote, "hooks/pre-receive"), `#!/bin/sh
if [ ! -e rejected ]; then
  touch rejected
  exit 1
fi
`, { mode: 0o755 });
  writeFileSync(join(source, "generated/health.json"), "new health");
  const result = publish(source, "source");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(git(remote, ["rev-parse", "main"]), base);
});

test("提交身份取自仓库拥有者，fork 不会沿用原仓库的身份", (t) => {
  const { live, remote } = fixture(t);
  writeFileSync(join(live, "generated/live.m3u"), "updated");
  const result = publish(live, "live");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const owner = "fork-owner <42+fork-owner@users.noreply.github.com>";
  assert.equal(git(remote, ["log", "-1", "--format=%an <%ae>|%cn <%ce>", "main"]), `${owner}|${owner}`);
});

test("无变化不提交，发布时仅包含本任务的产物", (t) => {
  const { live, remote } = fixture(t);
  const base = git(remote, ["rev-parse", "main"]);
  writeFileSync(join(live, "sources.json"), "unrelated");
  git(live, ["add", "sources.json"]);
  const unchanged = publish(live, "live");
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(git(remote, ["rev-parse", "main"]), base);
  writeFileSync(join(live, "generated/live.m3u"), "updated");
  const result = publish(live, "live");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(git(remote, ["show", "main:generated/live.m3u"]), "updated");
  assert.equal(git(remote, ["show", "main:sources.json"]), "old");
});

for (const [kind, changed] of [
  ["source", "sources.json"], ["live", "live/channels.json"],
  ["source", "generated/health.json"], ["live", "generated/live-health.json"],
]) {
  test(`${changed} 已变化，即使能无冲突合并也不发布旧的 ${kind} 结果`, (t) => {
    const jobs = fixture(t);
    const other = kind === "live" ? jobs.source : jobs.live;
    const latest = commitFile(other, changed, "newer");
    git(other, ["push", "origin", "HEAD:main"]);
    writeFileSync(join(jobs[kind], files[kind][0]), "outdated");
    const result = publish(jobs[kind], kind);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(git(jobs.remote, ["rev-parse", "main"]), latest);
    assert.equal(git(jobs.remote, ["show", "main:" + files[kind][0]]), "old");
  });
}
