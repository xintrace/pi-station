import { execFile } from "node:child_process";

function runGit(cwd, args) {
  return new Promise((resolvePromise, reject) => {
    execFile("git", args, { cwd, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return reject(err);
      resolvePromise(String(stdout ?? ""));
    });
  });
}

export { runGit };
