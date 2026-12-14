// 在 profile 的 node_modules 里为 vendor 包建立 junction（Windows 目录连接，不需要管理员权限）。
import { existsSync, lstatSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROFILE = process.env.DSH_PROFILE_DIR ?? join(homedir(), ".dsh", "profiles", "desktop");
const LINK = join(PROFILE, "node_modules", "dsh-aux-judge");
const TARGET = process.env.DSH_AUX_JUDGE_DIR ?? resolve(fileURLToPath(new URL("..", import.meta.url)));

if (existsSync(LINK)) {
	console.log("link exists:", lstatSync(LINK).isSymbolicLink() ? "symlink/junction" : "real directory");
} else {
	symlinkSync(TARGET, LINK, "junction");
	console.log("junction created");
}