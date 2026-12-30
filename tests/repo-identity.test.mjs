import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { registerSourceModules, tempWorkspace } from "./helpers.mjs";
registerSourceModules();
test("Shared clone and linked worktree identity follows commondir, port and remote case", async (t) => {
  const { RepoResolver, normalizeGitRemoteUrl, normalizeCanonicalPath } = await import("../src/core/repo-resolver.ts");
  const root = tempWorkspace(t);
  const clone = (name, remote) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".git", "config"), '[remote "origin"]\n  url = ' + remote + '\n');
    return dir;
  };
  const main = clone("main", "https://example.test/Team/Project.git");
  const alias = clone("different", "git@example.test:Team/Project.git");
  const linked = path.join(root, "linked");
  const gitdir = path.join(main, ".git", "worktrees", "linked");
  fs.mkdirSync(linked);
  fs.mkdirSync(gitdir, { recursive: true });
  fs.writeFileSync(path.join(linked, ".git"), "gitdir: " + path.relative(linked, gitdir));
  fs.writeFileSync(path.join(gitdir, "commondir"), "../..\n");
  const shared = new RepoResolver({ shareGitWorktrees: true });
  const id = shared.resolve(main).repoId;
  assert.equal(shared.resolve(alias).repoId, id);
  assert.equal(shared.resolve(linked).repoId, id);
  const separate = new RepoResolver();
  assert.notEqual(separate.resolve(main).repoId, separate.resolve(linked).repoId);
  assert.equal(normalizeGitRemoteUrl("ssh://git@EXAMPLE.test:8022/Team/Project.git"), "example.test:8022/Team/Project");
  assert.notEqual(shared.resolve(clone("different-case", "https://example.test/team/project")).repoId, id);
  if (process.platform !== "win32") {
    assert.notEqual(normalizeCanonicalPath(path.join(root, "Foo")), normalizeCanonicalPath(path.join(root, "foo")));
  }
});

